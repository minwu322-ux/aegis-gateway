import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import {
  Scrubber,
  type CustomRedactionRule,
  type SensitiveKind,
} from '../privacy/scrubber.js';
import { PassiveBalancer } from '../router/balancer.js';
import {
  fromProtocol,
  toProtocol,
  translateResponse,
  translateSseStream,
  type Protocol,
} from '../adapters/protocol.js';
import {
  Ledger,
  estimateCostUsd,
  extractSseUsage,
  extractUsage,
  type UsageMetrics,
} from '../ledger/ledger.js';

export interface GatewayConfig {
  readonly routes: readonly {
    readonly id: string;
    readonly url: string;
    readonly protocol: Protocol;
    readonly model?: string;
  }[];
  readonly ledgerPath: string;
  readonly budgetUsd?: number;
  readonly redactionRules?: readonly CustomRedactionRule[];
  readonly apiKeys?: readonly string[];
  readonly rateLimitPerMin?: number;
  readonly maxRetries?: number;
  readonly retryBaseMs?: number;
  readonly uiDir?: string;
}

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

export interface AuditEvent {
  readonly at: string;
  readonly route: string;
  readonly count: number;
  readonly kinds: readonly SensitiveKind[];
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

async function body(req: IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) raw += chunk.toString();
  return raw ? (JSON.parse(raw) as unknown) : {};
}

export function createGateway(config: GatewayConfig) {
  const balancer = new PassiveBalancer(config.routes.map((r) => r.id));
  const ledger = new Ledger({
    path: config.ledgerPath,
    ...(config.budgetUsd === undefined ? {} : { budgetUsd: config.budgetUsd }),
  });
  let totalRedactions = 0;
  let totalRequests = 0;
  const startedAt = Date.now();
  const totalTokens = { input: 0, output: 0, cached: 0, reasoning: 0 };
  const byKind: Record<SensitiveKind, number> = {
    email: 0,
    ipv4: 0,
    path: 0,
    secret: 0,
    jwt: 0,
    phone: 0,
    custom: 0,
  };
  const recentEvents: AuditEvent[] = [];
  const rateBuckets = new Map<string, number[]>();
  const checkRateLimit = (clientKey: string): { allowed: boolean; retryAfterSec: number } => {
    const limit = config.rateLimitPerMin;
    if (!limit || limit <= 0) return { allowed: true, retryAfterSec: 0 };
    const now = Date.now();
    const windowStart = now - 60_000;
    const hits = (rateBuckets.get(clientKey) ?? []).filter((t) => t > windowStart);
    if (hits.length >= limit) {
      const oldest = hits[0]!;
      rateBuckets.set(clientKey, hits);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000)) };
    }
    hits.push(now);
    rateBuckets.set(clientKey, hits);
    return { allowed: true, retryAfterSec: 0 };
  };
  const recordAudit = (route: string, scrubber: Scrubber): void => {
    const items = scrubber.redactions;
    if (items.length === 0) return;
    totalRedactions += items.length;
    const kinds = new Set<SensitiveKind>();
    for (const item of items) {
      byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
      kinds.add(item.kind);
    }
    recentEvents.push({
      at: new Date().toISOString(),
      route,
      count: items.length,
      kinds: [...kinds],
    });
    if (recentEvents.length > 50) recentEvents.splice(0, recentEvents.length - 50);
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/api/health')
        return json(res, 200, {
          status: 'ok',
          routes: config.routes.length,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        });
      if (req.method === 'GET' && url.pathname === '/api/routes')
        return json(res, 200, balancer.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/ledger')
        return json(res, 200, { entries: ledger.list(), totalUsd: ledger.totalUsd() });
      if (req.method === 'GET' && url.pathname === '/api/audit')
        return json(res, 200, {
          redactions: totalRedactions,
          byKind: { ...byKind },
          events: [...recentEvents],
          mode: 'local',
        });
      if (req.method === 'GET' && url.pathname === '/metrics') {
        const lines: string[] = [
          '# HELP aegis_requests_total Total proxied LLM requests.',
          '# TYPE aegis_requests_total counter',
          `aegis_requests_total ${totalRequests}`,
          '# HELP aegis_redactions_total Total redacted sensitive values.',
          '# TYPE aegis_redactions_total counter',
          `aegis_redactions_total ${totalRedactions}`,
          '# HELP aegis_redactions_by_kind_total Redactions partitioned by kind.',
          '# TYPE aegis_redactions_by_kind_total counter',
          ...Object.entries(byKind).map(
            ([k, v]) => `aegis_redactions_by_kind_total{kind="${k}"} ${v}`,
          ),
          '# HELP aegis_tokens_total Total observed LLM tokens.',
          '# TYPE aegis_tokens_total counter',
          `aegis_tokens_total{type="input"} ${totalTokens.input}`,
          `aegis_tokens_total{type="output"} ${totalTokens.output}`,
          `aegis_tokens_total{type="cached"} ${totalTokens.cached}`,
          `aegis_tokens_total{type="reasoning"} ${totalTokens.reasoning}`,
          '# HELP aegis_spend_usd_total Cumulative estimated spend in USD.',
          '# TYPE aegis_spend_usd_total gauge',
          `aegis_spend_usd_total ${ledger.totalUsd().toFixed(8)}`,
          '# HELP aegis_route_ewma_ms Observed EWMA latency per route.',
          '# TYPE aegis_route_ewma_ms gauge',
          ...balancer.snapshot().map((s) => `aegis_route_ewma_ms{route="${s.id}"} ${s.ewmaMs.toFixed(2)}`),
        ];
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(lines.join('\n') + '\n');
        return;
      }
      if (
        config.uiDir &&
        req.method === 'GET' &&
        !url.pathname.startsWith('/api/') &&
        !url.pathname.startsWith('/v1/')
      ) {
        const rootDir = resolve(config.uiDir);
        const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
        let decodedPath = '';
        try {
          decodedPath = decodeURIComponent(rawPath);
        } catch {
          return json(res, 400, { error: 'bad_path' });
        }
        if (
          rawPath.toLowerCase().includes('%2e%2e') ||
          decodedPath.toLowerCase().includes('%2e%2e') ||
          decodedPath.includes('\0') ||
          decodedPath.includes('\\') ||
          decodedPath.includes('..')
        ) {
          return json(res, 403, { error: 'forbidden' });
        }
        const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
        const full = resolve(rootDir, rel);
        if (full !== rootDir && !full.startsWith(rootDir + sep)) {
          return json(res, 403, { error: 'forbidden' });
        }
        try {
          const data = await readFile(full);
          const mime = MIME[extname(full).toLowerCase()] ?? 'application/octet-stream';
          res.writeHead(200, { 'content-type': mime });
          res.end(data);
          return;
        } catch {
          return json(res, 404, { error: 'not_found' });
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/export') {
        const format = url.searchParams.get('format') ?? 'jsonl';
        if (format !== 'jsonl' && format !== 'csv')
          return json(res, 400, { error: 'invalid_format' });
        res.writeHead(200, {
          'content-type':
            format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
          'content-disposition': 'attachment; filename="aegis-ledger.' + format + '"',
        });
        res.end(format === 'csv' ? ledger.exportCsv() : ledger.exportJsonl());
        return;
      }
      if (
        req.method !== 'POST' ||
        !['/v1/responses', '/v1/chat/completions', '/v1/messages'].includes(url.pathname)
      )
        return json(res, 404, { error: 'not_found' });
      if (config.apiKeys && config.apiKeys.length > 0) {
        const auth = req.headers.authorization ?? '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (!token || !config.apiKeys.includes(token)) {
          return json(res, 401, { error: 'unauthorized' });
        }
      }
      const clientKey = req.headers.authorization ?? req.socket.remoteAddress ?? 'local';
      const rl = checkRateLimit(clientKey);
      if (!rl.allowed) {
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'retry-after': String(rl.retryAfterSec),
        });
        res.end(JSON.stringify({ error: 'rate_limited', retryAfterSec: rl.retryAfterSec }));
        return;
      }
      const input = await body(req);
      const source: Protocol = url.pathname.endsWith('/messages')
        ? 'anthropic'
        : url.pathname.endsWith('/completions')
          ? 'openai-chat'
          : 'openai-responses';
      const scrubber = new Scrubber(undefined, config.redactionRules);
      const safeRequest = JSON.parse(scrubber.redact(JSON.stringify(input))) as unknown;
      const canonical = fromProtocol(source, safeRequest);
      const attempted: string[] = [];
      let last: Response | undefined;
      let selectedRoute = '';
      let selectedProtocol: Protocol = source;
      let selectedModel = canonical.model;
      while (attempted.length < config.routes.length) {
        const routeId = balancer.choose(attempted);
        if (!routeId) break;
        attempted.push(routeId);
        const route = config.routes.find((item) => item.id === routeId);
        if (!route) continue;
        const outgoing = toProtocol(route.protocol, {
          ...canonical,
          model: route.model ?? canonical.model,
        });
        const maxRetries = Math.max(0, config.maxRetries ?? 0);
        const retryBaseMs = Math.max(1, config.retryBaseMs ?? 10);
        let upstream: Response | undefined;
        let lastErr: unknown;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          const start = Date.now();
          try {
            const resp = await fetch(route.url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
              },
              body: JSON.stringify(outgoing),
              signal: AbortSignal.timeout(120_000),
            });
            balancer.report(route.id, resp.status, Date.now() - start);
            upstream = resp;
            if ((resp.status === 429 || resp.status >= 500) && attempt < maxRetries) {
              await new Promise((r) => setTimeout(r, retryBaseMs * 2 ** attempt));
              continue;
            }
            break;
          } catch (err) {
            lastErr = err;
            balancer.report(route.id, 502, Date.now() - start);
            if (attempt < maxRetries) {
              await new Promise((r) => setTimeout(r, retryBaseMs * 2 ** attempt));
              continue;
            }
          }
        }
        if (!upstream) {
          if (attempted.length >= config.routes.length) throw lastErr ?? new Error('upstream_failed');
          continue;
        }
        last = upstream;
        selectedRoute = route.id;
        selectedProtocol = route.protocol;
        selectedModel = route.model ?? canonical.model;
        if (upstream.status !== 429 && upstream.status < 500) break;
      }
      if (!last) return json(res, 503, { error: 'no_routes_available' });
      recordAudit(selectedRoute, scrubber);
      totalRequests++;
      const contentType = last.headers.get('content-type') ?? 'application/json';
      let usage: UsageMetrics = {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
      };
      if (contentType.includes('text/event-stream')) {
        res.writeHead(last.status, {
          'content-type': contentType,
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const reader = last.body?.getReader();
        const decoder = new TextDecoder('utf-8');
        let sseBuf = '';
        const extractFrameDelta = (sseText: string): string => {
          let out = '';
          for (const line of sseText.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') continue;
            try {
              const obj = JSON.parse(raw) as Record<string, unknown>;
              const choices = Array.isArray(obj.choices)
                ? (obj.choices as Record<string, unknown>[])
                : [];
              const d = choices[0]?.delta;
              if (d && typeof d === 'object' && 'content' in d && typeof d.content === 'string') {
                out += d.content;
              } else if (
                obj.delta &&
                typeof obj.delta === 'object' &&
                'text' in obj.delta &&
                typeof obj.delta.text === 'string'
              ) {
                out += obj.delta.text;
              } else if (typeof obj.delta === 'string') {
                out += obj.delta;
              }
            } catch {
              // ignore non-JSON SSE data
            }
          }
          return out;
        };
        const formatSourceDelta = (content: string): string => {
          const shaped =
            source === 'openai-chat'
              ? { choices: [{ index: 0, delta: { content }, finish_reason: null }] }
              : source === 'anthropic'
                ? { type: 'content_block_delta', delta: { type: 'text_delta', text: content } }
                : { type: 'response.output_text.delta', delta: content };
          return `data: ${JSON.stringify(shaped)}\n\n`;
        };
        const processFrame = (frame: string): void => {
          if (!frame.trim()) return;
          const partial = extractSseUsage(selectedProtocol, frame);
          usage = {
            inputTokens: partial.inputTokens ?? usage.inputTokens,
            outputTokens: partial.outputTokens ?? usage.outputTokens,
            cachedTokens: partial.cachedTokens ?? usage.cachedTokens,
            reasoningTokens: partial.reasoningTokens ?? usage.reasoningTokens,
          };
          const translated = translateSseStream(selectedProtocol, source, frame + '\n\n');
          if (!translated) return;
          if (translated.includes('[DONE]') || translated.includes('message_stop') || translated.includes('response.completed')) {
            const flushed = scrubber.flushRestore();
            if (flushed) res.write(formatSourceDelta(flushed));
            res.write(translated);
            return;
          }
          const deltaText = extractFrameDelta(translated);
          if (deltaText) {
            const restored = scrubber.restoreChunk(deltaText);
            if (restored) res.write(formatSourceDelta(restored));
          } else {
            res.write(translated);
          }
        };
        if (reader) {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuf += decoder.decode(value, { stream: true });
            const frames = sseBuf.split(/\r?\n\r?\n/);
            sseBuf = frames.pop() ?? '';
            for (const frame of frames) processFrame(frame);
          }
          sseBuf += decoder.decode();
          if (sseBuf.trim()) processFrame(sseBuf);
        } else {
          const text = await last.text();
          for (const frame of text.split(/\r?\n\r?\n/)) processFrame(frame);
        }
        const tail = scrubber.flushRestore();
        if (tail) res.write(formatSourceDelta(tail));
        totalTokens.input += usage.inputTokens;
        totalTokens.output += usage.outputTokens;
        totalTokens.cached += usage.cachedTokens;
        totalTokens.reasoning += usage.reasoningTokens;
        await ledger.record({
          route: selectedRoute,
          ...usage,
          usd: estimateCostUsd(selectedModel, usage),
        });
        res.end();
        return;
      }
      const result = await last.text();
      let payload: unknown;
      try {
        payload = JSON.parse(result) as unknown;
      } catch {
        payload = result;
      }
      if (typeof payload === 'object' && payload !== null) {
        usage = extractUsage(selectedProtocol, payload);
      }
      const translated =
        typeof payload === 'object' && payload !== null
          ? translateResponse(selectedProtocol, source, payload)
          : payload;
      totalTokens.input += usage.inputTokens;
      totalTokens.output += usage.outputTokens;
      totalTokens.cached += usage.cachedTokens;
      totalTokens.reasoning += usage.reasoningTokens;
      await ledger.record({
        route: selectedRoute,
        ...usage,
        usd: estimateCostUsd(selectedModel, usage),
      });
      res.writeHead(last.status, { 'content-type': contentType });
      res.end(scrubber.restore(JSON.stringify(translated)));
    } catch (error) {
      if (!res.headersSent)
        json(res, 400, { error: error instanceof Error ? error.message : 'request_failed' });
      else res.destroy();
    }
  });
  return {
    server,
    balancer,
    ledger,
    async listen(port = 8787, host = '127.0.0.1'): Promise<void> {
      await ledger.load();
      await new Promise<void>((resolve) => server.listen(port, host, resolve));
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

export async function loadConfig(path: string): Promise<GatewayConfig> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (typeof raw !== 'object' || raw === null || !('routes' in raw) || !Array.isArray(raw.routes))
    throw new Error('Invalid config');
  return raw as GatewayConfig;
}
