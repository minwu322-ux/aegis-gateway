import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
export interface LedgerEntry {
  readonly id: string;
  readonly at: string;
  readonly route: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly reasoningTokens: number;
  readonly usd: number;
}
export interface LedgerOptions {
  readonly path: string;
  readonly budgetUsd?: number;
  readonly onAlert?: (spent: number, budget: number) => void;
}
export class Ledger {
  readonly #path: string;
  readonly #budget: number;
  readonly #alert?: (spent: number, budget: number) => void;
  readonly #entries: LedgerEntry[] = [];
  #chain: Promise<void> = Promise.resolve();
  #alerted = false;
  constructor(options: LedgerOptions) {
    this.#path = options.path;
    this.#budget = options.budgetUsd ?? Number.POSITIVE_INFINITY;
    this.#alert = options.onAlert;
  }
  async load(): Promise<void> {
    try {
      const data = await readFile(this.#path, 'utf8');
      for (const line of data.split('\n').filter(Boolean)) {
        const value: unknown = JSON.parse(line);
        if (isEntry(value)) this.#entries.push(value);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  async record(input: Omit<LedgerEntry, 'id' | 'at'>): Promise<LedgerEntry> {
    if (
      ![
        input.inputTokens,
        input.outputTokens,
        input.cachedTokens,
        input.reasoningTokens,
        input.usd,
      ].every((v) => Number.isFinite(v) && v >= 0)
    )
      throw new Error('Ledger metrics must be finite and non-negative');
    const entry: LedgerEntry = {
      ...input,
      id: `${Date.now().toString(36)}-${this.#entries.length + 1}`,
      at: new Date().toISOString(),
    };
    this.#chain = this.#chain.then(async () => {
      await mkdir(dirname(this.#path), { recursive: true });
      await appendFile(this.#path, `${JSON.stringify(entry)}\n`, 'utf8');
      this.#entries.push(entry);
      const spent = this.totalUsd();
      if (!this.#alerted && spent >= this.#budget) {
        this.#alerted = true;
        this.#alert?.(spent, this.#budget);
      }
    });
    await this.#chain;
    return entry;
  }
  list(): readonly LedgerEntry[] {
    return [...this.#entries];
  }
  totalUsd(): number {
    return this.#entries.reduce((sum, entry) => sum + entry.usd, 0);
  }
  exportJsonl(): string {
    return exportLedgerJsonl(this.#entries);
  }
  exportCsv(): string {
    return exportLedgerCsv(this.#entries);
  }
}
const csvColumns: readonly (keyof LedgerEntry)[] = [
  'id',
  'at',
  'route',
  'inputTokens',
  'outputTokens',
  'cachedTokens',
  'reasoningTokens',
  'usd',
];
function csvCell(value: string | number): string {
  const raw = String(value);
  return /[",\r\n]/.test(raw) ? `"${raw.replaceAll('"', '""')}"` : raw;
}
export function exportLedgerJsonl(entries: readonly LedgerEntry[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : '');
}
export function exportLedgerCsv(entries: readonly LedgerEntry[]): string {
  return (
    [
      csvColumns.join(','),
      ...entries.map((entry) => csvColumns.map((column) => csvCell(entry[column])).join(',')),
    ].join('\r\n') + '\r\n'
  );
}
function isEntry(value: unknown): value is LedgerEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    'at' in value &&
    'route' in value &&
    'usd' in value &&
    typeof value.usd === 'number'
  );
}

export interface UsageMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly reasoningTokens: number;
}

const ZERO_USAGE: UsageMetrics = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  reasoningTokens: 0,
};

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function extractUsage(
  protocol: 'openai-responses' | 'openai-chat' | 'anthropic',
  payload: unknown,
): UsageMetrics {
  const root = asObj(payload);
  const usage = asObj(root.usage);
  if (Object.keys(usage).length === 0) return ZERO_USAGE;
  if (protocol === 'openai-chat') {
    const promptDetails = asObj(usage.prompt_tokens_details);
    const completionDetails = asObj(usage.completion_tokens_details);
    return {
      inputTokens: asNum(usage.prompt_tokens ?? usage.input_tokens),
      outputTokens: asNum(usage.completion_tokens ?? usage.output_tokens),
      cachedTokens: asNum(promptDetails.cached_tokens),
      reasoningTokens: asNum(completionDetails.reasoning_tokens),
    };
  }
  if (protocol === 'anthropic') {
    return {
      inputTokens: asNum(usage.input_tokens),
      outputTokens: asNum(usage.output_tokens),
      cachedTokens: asNum(usage.cache_read_input_tokens),
      reasoningTokens: 0,
    };
  }
  const inDetails = asObj(usage.input_tokens_details);
  const outDetails = asObj(usage.output_tokens_details);
  return {
    inputTokens: asNum(usage.input_tokens ?? usage.prompt_tokens),
    outputTokens: asNum(usage.output_tokens ?? usage.completion_tokens),
    cachedTokens: asNum(inDetails.cached_tokens),
    reasoningTokens: asNum(outDetails.reasoning_tokens),
  };
}

export function extractSseUsage(
  protocol: 'openai-responses' | 'openai-chat' | 'anthropic',
  sseFrame: string,
): Partial<UsageMetrics> {
  const out: { -readonly [K in keyof UsageMetrics]?: number } = {};
  for (const line of sseFrame.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      continue;
    }
    const obj = asObj(parsed);
    const candidate = obj.response && typeof obj.response === 'object' ? obj.response : obj;
    const usageContainer = asObj(asObj(candidate).usage);
    const messageUsage = asObj(asObj(obj.message).usage);
    const hasUsage = Object.keys(usageContainer).length > 0;
    const hasMsgUsage = Object.keys(messageUsage).length > 0;
    if (!hasUsage && !hasMsgUsage) continue;
    const extracted = extractUsage(
      protocol,
      hasUsage ? candidate : { usage: messageUsage },
    );
    if (extracted.inputTokens > 0) out.inputTokens = extracted.inputTokens;
    if (extracted.outputTokens > 0) out.outputTokens = extracted.outputTokens;
    if (extracted.cachedTokens > 0) out.cachedTokens = extracted.cachedTokens;
    if (extracted.reasoningTokens > 0) out.reasoningTokens = extracted.reasoningTokens;
  }
  return out;
}

export function estimateCostUsd(model: string, usage: UsageMetrics): number {
  const m = model.toLowerCase();
  let inRate = 2.5;
  let outRate = 10.0;
  let cacheRate = 1.25;
  if (m.includes('mini') || m.includes('haiku') || m.includes('flash')) {
    inRate = 0.15;
    outRate = 0.6;
    cacheRate = 0.075;
  } else if (m.includes('opus')) {
    inRate = 15.0;
    outRate = 75.0;
    cacheRate = 1.5;
  } else if (m.includes('sonnet')) {
    inRate = 3.0;
    outRate = 15.0;
    cacheRate = 0.3;
  }
  const billableInput = Math.max(0, usage.inputTokens - usage.cachedTokens);
  const usd =
    (billableInput * inRate +
      usage.cachedTokens * cacheRate +
      (usage.outputTokens + usage.reasoningTokens) * outRate) /
    1_000_000;
  return Number(usd.toFixed(8));
}
