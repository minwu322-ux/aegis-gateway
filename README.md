# AegisGateway

![CI](https://github.com/minwu322-ux/aegis-gateway/actions/workflows/ci.yml/badge.svg)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

![Preview](docs/preview.png)

Local-first, zero-probe AI privacy firewall and multi-protocol LLM proxy (`OpenAI Responses` 鈫?`OpenAI Chat` 鈫?`Anthropic Messages`) with reversible PII scrubbing, real incremental SSE streaming, token/cost accounting, and Prometheus observability.

## Features

- **Reversible PII Scrubber**: Redacts JWTs, API keys (`sk-`, `ghp_`, `AKIA`), emails, IPv4 addresses, local user paths, phone numbers, and custom regex rules before requests leave your machine; restores tokens on response (including tokens split across arbitrary SSE chunks via `restoreChunk`/`flushRestore`).
- **True Incremental SSE Streaming**: Reads upstream `ReadableStream` chunks incrementally and rehydrates redacted placeholders per text delta without buffering entire streams.
- **Usage Ledger & Cost Estimation**: Extracts real `input`, `output`, `cached`, and `reasoning` tokens across OpenAI Chat, OpenAI Responses, and Anthropic formats, persists append-only JSONL, and exports CSV/JSONL.
- **Zero-Probe Passive Router**: EWMA latency tracking and circuit breaking purely from observed traffic (never sends synthetic probes), plus optional exponential-backoff retries (`maxRetries`, `retryBaseMs`).
- **Security & Observability**: Optional Bearer `apiKeys` auth (`401`), per-client `rateLimitPerMin` (`429` + `retry-after`), live `/api/audit` (counts & categories only, never raw secrets), Prometheus `GET /metrics`, and chroot-safe static UI serving via `uiDir` / `AEGIS_UI_DIR` (blocks `%2e%2e` & double-encoded traversal).

## Quickstart

```bash
npm install
npm test          # Vitest suite (147 tests)
npm run build     # Compile TypeScript + Vite dashboard
npm run dev       # Launch dashboard preview
```

## CLI Usage

```bash
AEGIS_CONFIG=./config.json AEGIS_UI_DIR=./dist node dist/cli.js start
AEGIS_CONFIG=./config.json node dist/cli.js check
AEGIS_CONFIG=./config.json node dist/cli.js export csv
```

## Scope & Honest Boundaries

- Single-process local proxy suited for personal dev setups and small teams; not a distributed multi-region API gateway.
- Pricing table in `estimateCostUsd` uses built-in heuristic rates and should be configured for billing reconciliation.
