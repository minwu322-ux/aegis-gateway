# Architecture

```text
React dashboard (Vite)
         │ local telemetry endpoints
HTTP gateway ─── PassiveBalancer ─── configured relay
      │                  │
      ├─ Scrubber         └─ status/latency observations only
      ├─ Protocol adapters
      └─ JSONL Ledger
```

## Boundaries and invariants

- `src/privacy/scrubber.ts` has no I/O. It allocates opaque placeholders per scrubber instance and keeps reversible values in process memory only. Its regexes are heuristic coverage, not a complete PII classifier.
- `src/router/balancer.ts` does not probe relays. A route is selected from request observations: eligibility, health state, inflight count, EWMA latency, then deterministic tie breakers. 429 and 5xx observations increase failures; successful responses clear them. A cooldown excludes an open route until the clock passes its deadline.
- `src/adapters/protocol.ts` is pure JSON shaping for common OpenAI chat/responses and Anthropic message requests, plus a basic SSE event shaper. It is not a complete provider SDK.
- `src/ledger/ledger.ts` serializes append operations through one promise chain to avoid interleaved lines. It validates nonnegative finite measures. Its budget callback fires once per process instance after cumulative spend reaches its threshold.
- `src/server/index.ts` is the side-effecting Node HTTP integration. It binds to loopback by default, delegates route selection to the passive balancer, and writes usage records asynchronously. API paths currently provide local process telemetry; `/api/audit` reports metadata rather than storing a full request transcript.
- `src/web` presents local status and a scrubber playground. The UI demo does not automatically connect to a running gateway server.

## Operational considerations

The process-local scrubber vault is not persisted and does not synchronize across replicas. The sample HTTP handler is unauthenticated and intended for a trusted local environment only. A production deployment needs explicit authentication, robust configuration validation, provider-specific usage accounting, bounded request bodies, stream cancellation and backpressure handling, and fuller protocol conformance tests.
