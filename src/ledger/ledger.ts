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
