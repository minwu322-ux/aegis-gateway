# AegisGateway

AegisGateway is a local first privacy gateway for routing model requests through passive relays. It includes a reversible in memory PII scrubber, custom redaction rules, protocol conversion, a passive EWMA route selector, an append only ledger, a CLI, and a React dashboard. It does not ship credentials or generate health probes.

## Quick start

Requires Node.js 22 or later.

```sh
npm install --no-audit --no-fund
npm run dev
```

The Vite dashboard runs at `http://localhost:5173`. The HTTP gateway can be started with the CLI after building:

```sh
cp config.example.json config.json
npm run build
node dist/cli.js check
node dist/cli.js start
```

Set `AEGIS_CONFIG` to select a config file, `AEGIS_HOST` to choose the bind address (defaults to `127.0.0.1`), and `AEGIS_PORT` to choose the port (defaults to `8787`). `check`, `audit`, and `export [jsonl|csv]` provide config summary, local audit status, and ledger exports. No real API keys are required or included. Keep the unauthenticated gateway on loopback unless you add access controls.

## Configuration

Copy `config.example.json` and set relay URLs and protocols. Custom rules can be added with regex patterns:

```json
{
  "routes": [{ "id": "local-model", "url": "http://127.0.0.1:11434/v1/chat/completions", "protocol": "openai-chat" }],
  "ledgerPath": "./data/ledger.jsonl",
  "redactionRules": [{ "name": "internal-id", "pattern": "internal-[0-9]+", "flags": "gi" }]
}
```

Rules accept `pattern`, optional JavaScript regex `flags`, and an optional `replacement`. Replacements default to the matched value so the local in memory vault can restore it in the response. Patterns are limited to 512 characters. The scrubber buffers streamed text until flush to keep matches spanning arbitrary chunks from leaking.

## API

- `GET /api/health`, `/api/routes`, `/api/ledger`, `/api/audit`
- `GET /api/export?format=jsonl` or `format=csv`
- `POST /v1/responses`, `/v1/chat/completions`, `/v1/messages`

The gateway retries 429 and 5xx responses against other configured routes in the same request. It records observed status and latency only; it does not probe providers. The ledger currently stores zero usage values because provider usage formats and pricing are not configured.

## Dataflow

```mermaid
flowchart LR
  Client --> Gateway[HTTP gateway]
  Gateway --> Scrubber[Local scrubber]
  Scrubber --> Adapter[Protocol adapter]
  Adapter --> Balancer[Passive route selector]
  Balancer --> Provider[Configured relay]
  Provider --> Adapter
  Adapter --> Scrubber
  Scrubber --> Client
  Gateway --> Ledger[Append only ledger]
  Dashboard --> API[Local API]
  API --> Ledger
```

## Development

```sh
npm run typecheck
npm test
npm run build
```

The scrubber is pattern based and cannot guarantee detection of every form of sensitive data. Protocol conversion covers common JSON shapes, not every provider API detail. Review adapters and add authentication, limits, and operational controls before production use.

## Layout

`src/privacy` and `src/router` contain deterministic core behavior; `src/adapters` handles protocol shapes; `src/ledger` owns local persistence and exports; `src/server` integrates HTTP and upstream I/O; `src/cli.ts` exposes local commands; `src/web` contains the dashboard; `tests` covers core and integration behavior.
