export interface RouteState {
  readonly id: string;
  readonly healthy: boolean;
  readonly inflight: number;
  readonly ewmaMs: number;
  readonly failures: number;
  readonly openUntil: number;
  readonly requests: number;
}
export interface BalancerOptions {
  readonly alpha?: number;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly now?: () => number;
}
export class PassiveBalancer {
  readonly #states = new Map<
    string,
    {
      healthy: boolean;
      inflight: number;
      ewmaMs: number;
      failures: number;
      openUntil: number;
      requests: number;
    }
  >();
  readonly #alpha: number;
  readonly #threshold: number;
  readonly #cooldown: number;
  readonly #now: () => number;
  constructor(ids: readonly string[], options: BalancerOptions = {}) {
    if (!ids.length || new Set(ids).size !== ids.length)
      throw new Error('Routes must be non-empty and unique');
    this.#alpha = options.alpha ?? 0.25;
    this.#threshold = options.failureThreshold ?? 3;
    this.#cooldown = options.cooldownMs ?? 30_000;
    this.#now = options.now ?? Date.now;
    if (!(this.#alpha > 0 && this.#alpha <= 1) || this.#threshold < 1 || this.#cooldown < 0)
      throw new Error('Invalid balancer options');
    for (const id of ids)
      this.#states.set(id, {
        healthy: true,
        inflight: 0,
        ewmaMs: 0,
        failures: 0,
        openUntil: 0,
        requests: 0,
      });
  }
  choose(exclude: readonly string[] = []): string | undefined {
    const now = this.#now();
    const blocked = new Set(exclude);
    const eligible = [...this.#states].filter(([id, s]) => !blocked.has(id) && s.openUntil <= now);
    eligible.sort(
      (a, b) =>
        Number(!a[1].healthy) - Number(!b[1].healthy) ||
        a[1].inflight - b[1].inflight ||
        a[1].ewmaMs - b[1].ewmaMs ||
        a[1].requests - b[1].requests ||
        a[0].localeCompare(b[0]),
    );
    const selected = eligible[0];
    if (!selected) return undefined;
    selected[1].inflight++;
    selected[1].requests++;
    return selected[0];
  }
  report(id: string, status: number, latencyMs: number): void {
    const s = this.#states.get(id);
    if (!s) throw new Error(`Unknown route: ${id}`);
    s.inflight = Math.max(0, s.inflight - 1);
    const latency = Number.isFinite(latencyMs) ? Math.max(0, latencyMs) : 0;
    s.ewmaMs = s.ewmaMs === 0 ? latency : this.#alpha * latency + (1 - this.#alpha) * s.ewmaMs;
    if (status === 429 || status >= 500) {
      s.failures++;
      s.healthy = false;
      if (s.failures >= this.#threshold) s.openUntil = this.#now() + this.#cooldown;
    } else if (status >= 200 && status < 400) {
      s.failures = 0;
      s.healthy = true;
      s.openUntil = 0;
    }
  }
  snapshot(): readonly RouteState[] {
    return [...this.#states].map(([id, s]) => ({ id, ...s }));
  }
}
