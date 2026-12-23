import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Scrubber, type CustomRedactionRule } from '../privacy/scrubber.js';
import { PassiveBalancer } from '../router/balancer.js';
import {
  fromProtocol,
  toProtocol,
  translateResponse,
  translateSseStream,
  type Protocol,
} from '../adapters/protocol.js';
import { Ledger } from '../ledger/ledger.js';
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
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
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
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/api/health')
        return json(res, 200, { status: 'ok', routes: config.routes.length });
      if (req.method === 'GET' && url.pathname === '/api/routes')
        return json(res, 200, balancer.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/ledger')
        return json(res, 200, { entries: ledger.list(), totalUsd: ledger.totalUsd() });
      if (req.method === 'GET' && url.pathname === '/api/audit')
        return json(res, 200, { redactions: 0, mode: 'local' });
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
        const start = Date.now();
        const upstream = await fetch(route.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
          },
          body: JSON.stringify(outgoing),
          signal: AbortSignal.timeout(120_000),
        });
        balancer.report(route.id, upstream.status, Date.now() - start);
        last = upstream;
        selectedRoute = route.id;
        if (upstream.status !== 429 && upstream.status < 500) break;
      }
      if (!last) return json(res, 503, { error: 'no_routes_available' });
      const contentType = last.headers.get('content-type') ?? 'application/json';
      res.writeHead(last.status, { 'content-type': contentType });
      if (contentType.includes('text/event-stream')) {
        res.write(
          translateSseStream(
            config.routes.find((item) => item.id === selectedRoute)!.protocol,
            source,
            await last.text(),
          ),
        );
        res.end();
      } else {
        const result = await last.text();
        let payload: unknown;
        try {
          payload = JSON.parse(result) as unknown;
        } catch {
          payload = result;
        }
        const translated =
          typeof payload === 'object' && payload !== null
            ? translateResponse(
                config.routes.find((item) => item.id === selectedRoute)!.protocol,
                source,
                payload,
              )
            : payload;
        res.end(scrubber.restore(scrubber.redact(JSON.stringify(translated))));
      }
      void ledger
        .record({
          route: selectedRoute,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          reasoningTokens: 0,
          usd: 0,
        })
        .catch(() => undefined);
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
