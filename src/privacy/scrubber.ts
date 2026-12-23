function createSessionId(): string {
  return String(Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
}

export type SensitiveKind = 'email' | 'ipv4' | 'path' | 'secret' | 'jwt' | 'phone' | 'custom';
export interface Redaction {
  readonly token: string;
  readonly value: string;
  readonly kind: SensitiveKind;
}
export interface CustomRedactionRule {
  readonly pattern: string;
  readonly flags?: string;
  readonly replacement?: string;
  readonly name?: string;
}
const rules: ReadonlyArray<readonly [SensitiveKind, RegExp]> = [
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['secret', /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/g],
  ['email', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi],
  ['ipv4', /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g],
  [
    'path',
    /(?:[A-Z]:\\(?:Users|Documents and Settings)\\[^\s"']+|\/(?:Users|home|root|private\/var)\/[^\s"']+)/gi,
  ],
  ['phone', /(?<!\w)(?:\+?\d[\d ().-]{8,}\d)(?!\w)/g],
];
export class Scrubber {
  readonly #vault = new Map<string, Redaction>();
  readonly #custom: readonly { readonly pattern: RegExp; readonly replacement?: string }[];
  #pending = '';
  #restorePending = '';
  readonly #session: string;
  constructor(
    session: string = createSessionId(),
    customRules: readonly CustomRedactionRule[] = [],
  ) {
    this.#session = session.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'local';
    this.#custom = customRules.map((rule) => {
      if (!rule.pattern || rule.pattern.length > 512)
        throw new Error('Custom pattern must be 1 to 512 characters');
      const flags = rule.flags ?? 'g';
      if (/[^dgimsuvy]/.test(flags) || new Set(flags).size !== flags.length)
        throw new Error('Invalid custom regex flags');
      try {
        return {
          pattern: new RegExp(rule.pattern, flags.includes('g') ? flags : flags + 'g'),
          ...(rule.replacement === undefined ? {} : { replacement: rule.replacement }),
        };
      } catch {
        throw new Error('Invalid custom regex pattern');
      }
    });
  }
  get redactions(): readonly Redaction[] {
    return [...this.#vault.values()];
  }
  redact(input: string): string {
    let out = input;
    const apply = (pattern: RegExp, kind: SensitiveKind, replacement?: string): void => {
      pattern.lastIndex = 0;
      out = out.replace(pattern, (value) => {
        const token =
          '[AEGIS_' + this.#session + '_' + (this.#vault.size + 1) + '_' + kind.toUpperCase() + ']';
        this.#vault.set(token, {
          token,
          value: replacement === undefined ? value : replacement.replaceAll('$0', value),
          kind,
        });
        return token;
      });
    };
    for (const [kind, pattern] of rules) apply(pattern, kind);
    for (const rule of this.#custom) apply(rule.pattern, 'custom', rule.replacement);
    return out;
  }
  restore(input: string): string {
    let out = input;
    for (const entry of this.#vault.values()) out = out.split(entry.token).join(entry.value);
    return out;
  }
  restoreChunk(chunk: string): string {
    if (!chunk && !this.#restorePending) return '';
    const combined = this.#restorePending + chunk;
    const prefix = '[AEGIS_';
    let holdFrom = -1;
    const lastBracket = combined.lastIndexOf('[');
    if (lastBracket >= 0) {
      const tail = combined.slice(lastBracket);
      if (tail.length < prefix.length && prefix.startsWith(tail)) {
        holdFrom = lastBracket;
      } else if (tail.startsWith(prefix) && !tail.includes(']') && tail.length < 64) {
        holdFrom = lastBracket;
      }
    }
    if (holdFrom >= 0) {
      this.#restorePending = combined.slice(holdFrom);
      return this.restore(combined.slice(0, holdFrom));
    }
    this.#restorePending = '';
    return this.restore(combined);
  }
  flushRestore(): string {
    const out = this.restore(this.#restorePending);
    this.#restorePending = '';
    return out;
  }
  push(chunk: string): string {
    this.#pending += chunk;
    return '';
  }
  flush(): string {
    const result = this.redact(this.#pending);
    this.#pending = '';
    return result;
  }
}
export function redactText(
  input: string,
  session?: string,
): { readonly text: string; readonly scrubber: Scrubber } {
  const scrubber = new Scrubber(session);
  return { text: scrubber.redact(input), scrubber };
}
export function isSafeIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !value.includes('..') && !/[\\/\0]/.test(value);
}
