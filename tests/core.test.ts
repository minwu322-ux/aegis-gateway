import { describe, expect, it } from 'vitest';
import { Scrubber } from '../src/privacy/scrubber.js';
import { PassiveBalancer } from '../src/router/balancer.js';
import { fromProtocol, toProtocol } from '../src/adapters/protocol.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import {
  Ledger,
  exportLedgerCsv,
  exportLedgerJsonl,
  type LedgerEntry,
} from '../src/ledger/ledger.js';
import { createGateway } from '../src/server/index.js';

describe('privacy scrubber', () => {
  it('redacts and rehydrates email, IP, paths and API keys', () => {
    const s = new Scrubber('test');
    const source = 'a@example.com 192.168.1.7 /home/alex/doc sk-abcdefghijklmnop';
    const safe = s.redact(source);
    expect(safe).not.toContain('a@example.com');
    expect(s.restore(safe)).toBe(source);
    expect(s.redactions.length).toBe(4);
  });
  it('redacts JWT tokens', () => {
    const s = new Scrubber('jwt');
    expect(s.redact('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePart123')).toContain(
      'AEGIS_',
    );
  });
  it('retains arbitrary split boundaries', () => {
    const s = new Scrubber('chunks');
    const source = 'Email user@example.com and key sk-abcdefghijklmnop';
    let result = '';
    for (const char of source) result += s.push(char);
    result += s.flush();
    expect(s.restore(result)).toBe(source);
  });
  it('separates deterministic session tokens', () => {
    expect(new Scrubber('a').redact('x@y.com')).not.toBe(new Scrubber('b').redact('x@y.com'));
  });
  it('redacts and restores custom expressions', () => {
    const s = new Scrubber('custom', [{ pattern: 'acct-[0-9]{4}', replacement: 'masked:$0' }]);
    const out = s.redact('acct-1234');
    expect(out).not.toContain('acct-1234');
    expect(s.restore(out)).toBe('masked:acct-1234');
  });
  it('rejects malformed custom expressions and flags', () => {
    expect(() => new Scrubber('x', [{ pattern: '(' }])).toThrow();
    expect(() => new Scrubber('x', [{ pattern: 'x', flags: 'gg' }])).toThrow();
  });
  it.each(Array.from({ length: 50 }, (_, i) => i))(
    'redacts UTF-8-sensitive content across deterministic fragments %i',
    (seed) => {
      const source = `🚀 user${seed}@example.org key sk-abcdefghijklmnop`;
      const s = new Scrubber(`f${seed}`);
      let output = '';
      for (const char of source) output += s.push(char);
      output += s.flush();
      expect(s.restore(output)).toBe(source);
      expect(output).not.toContain(`user${seed}@example.org`);
    },
  );
  it.each(Array.from({ length: 72 }, (_, i) => i))(
    'does not alter ordinary deterministic text %i',
    (i) => {
      const value = `plain text case ${i} with no private values`;
      expect(new Scrubber(`t${i}`).redact(value)).toBe(value);
    },
  );
});

describe('passive balancer', () => {
  it('balances routes without probes and updates EWMA from reports', () => {
    const b = new PassiveBalancer(['a', 'b'], { alpha: 0.5 });
    const first = b.choose();
    expect(first).toBeDefined();
    b.report(first!, 200, 100);
    expect(b.snapshot().find((s) => s.id === first)?.ewmaMs).toBe(100);
  });
  it('opens circuit after configured failures', () => {
    const b = new PassiveBalancer(['a', 'b'], { failureThreshold: 1, cooldownMs: 1000 });
    b.report('a', 429, 10);
    expect(b.choose()).toBe('b');
  });
  it('excludes unavailable routes', () => {
    expect(new PassiveBalancer(['x']).choose(['x'])).toBeUndefined();
  });
  it('rejects duplicate and empty routes', () => {
    expect(() => new PassiveBalancer([])).toThrow();
    expect(() => new PassiveBalancer(['a', 'a'])).toThrow();
  });
});

describe('ledger exports', () => {
  const row: LedgerEntry = {
    id: '1',
    at: 'now',
    route: 'relay,"one"',
    inputTokens: 2,
    outputTokens: 3,
    cachedTokens: 0,
    reasoningTokens: 0,
    usd: 0.1,
  };
  it('serializes JSONL as independently parseable records', () => {
    expect(
      exportLedgerJsonl([row])
        .trim()
        .split('\\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([row]);
  });
  it('quotes CSV delimiters and uses stable columns', () => {
    const csv = exportLedgerCsv([row]);
    expect(csv.startsWith('id,at,route,inputTokens')).toBe(true);
    expect(csv).toContain('"relay,""one"""');
  });
  it('exports an empty CSV header', () => {
    expect(exportLedgerCsv([])).toContain('id,at,route');
  });
  it('records and reloads entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-'));
    try {
      const ledger = new Ledger({ path: join(dir, 'ledger.jsonl') });
      await ledger.record({
        route: 'r',
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        usd: 0,
      });
      const loaded = new Ledger({ path: join(dir, 'ledger.jsonl') });
      await loaded.load();
      expect(loaded.list()).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('gateway failover and export', () => {
  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    return address.port;
  }
  it.each([429, 503])('fails over after provider status %i', async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-gateway-'));
    let calls = 0;
    const provider = createServer((_req, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(failure);
        res.end('unavailable');
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      }
    });
    const providerPort = await listen(provider);
    const gateway = createGateway({
      routes: [
        { id: 'a', url: 'http://127.0.0.1:' + providerPort, protocol: 'openai-chat' },
        { id: 'b', url: 'http://127.0.0.1:' + providerPort, protocol: 'openai-chat' },
      ],
      ledgerPath: join(dir, 'ledger.jsonl'),
    });
    try {
      await gateway.listen(0);
      const address = gateway.server.address();
      if (!address || typeof address === 'string') throw new Error('missing gateway address');
      const response = await fetch('http://127.0.0.1:' + address.port + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
      });
      expect(response.status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('protocol translation', () => {
  it('converts chat messages into canonical request and responses payload', () => {
    const c = fromProtocol('openai-chat', {
      model: 'm',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
    });
    expect(toProtocol('openai-responses', c).input).toEqual([{ role: 'user', content: 'hello' }]);
  });
  it('moves Anthropic system prompt to canonical messages', () => {
    expect(
      fromProtocol('anthropic', { model: 'm', system: 'safe', messages: [] }).messages[0],
    ).toEqual({ role: 'system', content: 'safe' });
  });
  it('keeps non-object input safe', () => {
    expect(fromProtocol('openai-chat', null).messages).toEqual([]);
  });
});

describe('real audit, streaming SSE, and usage ledger integration', () => {
  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    return address.port;
  }

  it('tracks real audit counts and non-zero token/USD usage for JSON requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-audit-'));
    let seenUpstreamBody = '';
    const provider = createServer(async (req, res) => {
      for await (const chunk of req) seenUpstreamBody += chunk.toString();
      const parsed = JSON.parse(seenUpstreamBody) as {
        messages: { role: string; content: string }[];
      };
      const echoed = parsed.messages[0]?.content ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'gpt-4o',
          choices: [{ message: { content: 'Got: ' + echoed } }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 300,
            prompt_tokens_details: { cached_tokens: 400 },
            completion_tokens_details: { reasoning_tokens: 100 },
          },
        }),
      );
    });
    const providerPort = await listen(provider);
    const gateway = createGateway({
      routes: [{ id: 'primary', url: 'http://127.0.0.1:' + providerPort, protocol: 'openai-chat' }],
      ledgerPath: join(dir, 'ledger.jsonl'),
    });
    try {
      await gateway.listen(0);
      const addr = gateway.server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing gateway address');
      const base = 'http://127.0.0.1:' + addr.port;
      const resp = await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'contact alice@example.com with sk-1234567890abcdef' }],
        }),
      });
      expect(resp.status).toBe(200);
      expect(seenUpstreamBody).not.toContain('alice@example.com');
      expect(seenUpstreamBody).not.toContain('sk-1234567890abcdef');
      const payload = (await resp.json()) as {
        choices: { message: { content: string } }[];
      };
      expect(payload.choices[0]?.message.content).toContain('alice@example.com');
      expect(payload.choices[0]?.message.content).toContain('sk-1234567890abcdef');
      const audit = (await (await fetch(base + '/api/audit')).json()) as {
        redactions: number;
        byKind: Record<string, number>;
        events: unknown[];
      };
      expect(audit.redactions).toBe(2);
      expect(audit.byKind.email).toBe(1);
      expect(audit.byKind.secret).toBe(1);
      expect(audit.events.length).toBe(1);
      expect(JSON.stringify(audit)).not.toContain('alice@example.com');
      const ledgerResp = (await (await fetch(base + '/api/ledger')).json()) as {
        entries: LedgerEntry[];
        totalUsd: number;
      };
      expect(ledgerResp.entries).toHaveLength(1);
      expect(ledgerResp.entries[0]?.inputTokens).toBe(1200);
      expect(ledgerResp.entries[0]?.outputTokens).toBe(300);
      expect(ledgerResp.entries[0]?.cachedTokens).toBe(400);
      expect(ledgerResp.entries[0]?.reasoningTokens).toBe(100);
      expect(ledgerResp.totalUsd).toBeGreaterThan(0);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('streams SSE incrementally, restores tokens split across chunks, and records usage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-sse-'));
    const provider = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk.toString();
      const parsed = JSON.parse(raw) as { messages: { content: string }[] };
      const tokenMatch = parsed.messages[0]?.content.match(/\[AEGIS_[^\]]+\]/);
      const token = tokenMatch ? tokenMatch[0] : '';
      const splitAt = Math.max(1, Math.floor(token.length / 2));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: ' +
          JSON.stringify({ choices: [{ delta: { content: 'hi ' + token.slice(0, splitAt) } }] }) +
          '\n\n',
      );
      await new Promise((r) => setTimeout(r, 15));
      res.write(
        'data: ' +
          JSON.stringify({ choices: [{ delta: { content: token.slice(splitAt) + '!' } }] }) +
          '\n\n',
      );
      res.write(
        'data: ' +
          JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 500, completion_tokens: 100 },
          }) +
          '\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const providerPort = await listen(provider);
    const gateway = createGateway({
      routes: [{ id: 'sse', url: 'http://127.0.0.1:' + providerPort, protocol: 'openai-chat' }],
      ledgerPath: join(dir, 'ledger.jsonl'),
    });
    try {
      await gateway.listen(0);
      const addr = gateway.server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing gateway address');
      const base = 'http://127.0.0.1:' + addr.port;
      const resp = await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          stream: true,
          messages: [{ role: 'user', content: 'bob@example.org' }],
        }),
      });
      const sseText = await resp.text();
      const restored = sseText
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:') && !line.includes('[DONE]'))
        .map((line) => {
          const obj = JSON.parse(line.slice(5).trim()) as {
            choices?: { delta?: { content?: string } }[];
          };
          return obj.choices?.[0]?.delta?.content ?? '';
        })
        .join('');
      expect(restored).toBe('hi bob@example.org!');
      const ledgerResp = (await (await fetch(base + '/api/ledger')).json()) as {
        entries: LedgerEntry[];
        totalUsd: number;
      };
      expect(ledgerResp.entries[0]?.inputTokens).toBe(500);
      expect(ledgerResp.entries[0]?.outputTokens).toBe(100);
      expect(ledgerResp.totalUsd).toBeGreaterThan(0);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('gateway auth, rate limiting, and backoff retry', () => {
  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    return address.port;
  }

  it('enforces Bearer API keys and per-client rate limiting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-auth-'));
    const provider = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
    const port = await listen(provider);
    const gateway = createGateway({
      routes: [{ id: 'r1', url: 'http://127.0.0.1:' + port, protocol: 'openai-chat' }],
      ledgerPath: join(dir, 'ledger.jsonl'),
      apiKeys: ['secret-key-1'],
      rateLimitPerMin: 2,
    });
    try {
      await gateway.listen(0);
      const addr = gateway.server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing gateway address');
      const url = 'http://127.0.0.1:' + addr.port + '/v1/chat/completions';
      const body = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
      const unauth = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      expect(unauth.status).toBe(401);
      const ok1 = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer secret-key-1' }, body });
      expect(ok1.status).toBe(200);
      const ok2 = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer secret-key-1' }, body });
      expect(ok2.status).toBe(200);
      const limited = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer secret-key-1' }, body });
      expect(limited.status).toBe(429);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) => provider.close((e) => (e ? reject(e) : resolve())));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retries transient 503 with exponential backoff before succeeding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-retry-'));
    let calls = 0;
    const provider = createServer((_req, res) => {
      calls++;
      if (calls < 3) {
        res.writeHead(503);
        res.end('busy');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'recovered' } }] }));
    });
    const port = await listen(provider);
    const gateway = createGateway({
      routes: [{ id: 'r1', url: 'http://127.0.0.1:' + port, protocol: 'openai-chat' }],
      ledgerPath: join(dir, 'ledger.jsonl'),
      maxRetries: 2,
      retryBaseMs: 5,
    });
    try {
      await gateway.listen(0);
      const addr = gateway.server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing gateway address');
      const resp = await fetch('http://127.0.0.1:' + addr.port + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(resp.status).toBe(200);
      expect(calls).toBe(3);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) => provider.close((e) => (e ? reject(e) : resolve())));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Prometheus /metrics, static UI chroot, and CLI', () => {
  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    return address.port;
  }

  it('serves Prometheus metrics, static UI index, and blocks path traversal', async () => {
    const { writeFile } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'aegis-ui-'));
    const uiDir = join(dir, 'dist');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(uiDir, { recursive: true });
    await writeFile(join(uiDir, 'index.html'), '<h1>Aegis Live</h1>', 'utf8');
    const provider = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      );
    });
    const port = await listen(provider);
    const gateway = createGateway({
      routes: [{ id: 'p', url: 'http://127.0.0.1:' + port, protocol: 'openai-chat' }],
      ledgerPath: join(dir, 'ledger.jsonl'),
      uiDir,
    });
    try {
      await gateway.listen(0);
      const addr = gateway.server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing address');
      const base = 'http://127.0.0.1:' + addr.port;
      await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'x@y.com' }] }),
      });
      const metrics = await (await fetch(base + '/metrics')).text();
      expect(metrics).toContain('aegis_requests_total 1');
      expect(metrics).toContain('aegis_redactions_total 1');
      expect(metrics).toContain('aegis_tokens_total{type="input"} 20');
      const html = await (await fetch(base + '/')).text();
      expect(html).toContain('Aegis Live');
      const trav = await fetch(base + '/%2e%2e/ledger.jsonl');
      expect([403, 404]).toContain(trav.status);
      const travRaw = await fetch(base + '/assets/%252e%252e/ledger.jsonl');
      expect(travRaw.status).toBe(403);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) => provider.close((e) => (e ? reject(e) : resolve())));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs CLI check and export with clean newline output', async () => {
    const { writeFile } = await import('node:fs/promises');
    const { runCli } = await import('../src/cli.js');
    const dir = await mkdtemp(join(tmpdir(), 'aegis-cli-'));
    const cfgPath = join(dir, 'config.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        routes: [{ id: 'r1', url: 'http://127.0.0.1:9999', protocol: 'openai-chat' }],
        ledgerPath: join(dir, 'ledger.jsonl'),
      }),
      'utf8',
    );
    try {
      expect(await runCli(['check'], { AEGIS_CONFIG: cfgPath })).toBe(0);
      expect(await runCli(['export', 'csv'], { AEGIS_CONFIG: cfgPath })).toBe(0);
      expect(await runCli(['bogus'], { AEGIS_CONFIG: cfgPath })).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

  it('sets security headers and uptimeSec on /api/health', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aegis-hdr-'));
    const gateway = createGateway({
      routes: [{ id: 'r1', url: 'http://127.0.0.1:9999', protocol: 'openai-chat' }],
      ledgerPath: join(dir, 'ledger.jsonl'),
    });
    try {
      await gateway.listen(0);
      const addr = gateway.server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing address');
      const res = await fetch('http://127.0.0.1:' + addr.port + '/api/health');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as { status: string; uptimeSec: number };
      expect(body.status).toBe('ok');
      expect(body.uptimeSec).toBeGreaterThanOrEqual(0);
    } finally {
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
