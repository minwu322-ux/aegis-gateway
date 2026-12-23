import React, { useMemo, useState } from 'react';
import { Activity, Download, Search, Shield, SunMoon, Waypoints } from 'lucide-react';
import { Scrubber, type CustomRedactionRule } from '../privacy/scrubber.js';
interface AuditRow {
  readonly at: string;
  readonly route: string;
  readonly status: string;
  readonly detail: string;
}
export function App(): React.JSX.Element {
  const [dark, setDark] = useState(true);
  const [input, setInput] = useState('Contact alex@example.test from /home/alex/private.txt');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [pattern, setPattern] = useState('internal-[0-9]+');
  const [testText, setTestText] = useState('Reference internal-1234');
  const rule: CustomRedactionRule[] = [{ pattern }];
  let scrubber: Scrubber;
  try {
    scrubber = new Scrubber('demo', rule);
  } catch {
    scrubber = new Scrubber('demo');
  }
  const safe = scrubber.redact(input);
  const auditRows: AuditRow[] = [
    {
      at: 'Local session',
      route: 'privacy scrubber',
      status: 'active',
      detail: 'Rules applied before relay requests',
    },
  ];
  const visibleRows = useMemo(
    () =>
      auditRows.filter(
        (row) =>
          (filter === 'all' || row.status === filter) &&
          (row.route + row.detail).toLowerCase().includes(query.toLowerCase()),
      ),
    [auditRows, filter, query],
  );
  let tester = testText;
  try {
    tester = new Scrubber('tester', rule).redact(testText);
  } catch {
    tester = 'Invalid regular expression';
  }
  return (
    <main data-theme={dark ? 'dark' : 'light'} className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-icon">
            <Shield size={19} />
          </span>
          <span>
            Aegis<span className="brand-soft">Gateway</span>
            <small>LOCAL PRIVACY FIREWALL</small>
          </span>
        </div>
        <div className="top-actions">
          <span className="live">
            <i /> ZERO-PROBE ACTIVE
          </span>
          <button className="icon-button" aria-label="Toggle theme" onClick={() => setDark(!dark)}>
            <SunMoon size={18} />
          </button>
        </div>
      </header>
      <section className="hero">
        <div>
          <div className="eyebrow">
            PRIVACY CONTROL PLANE <span>·</span> LOCAL FIRST
          </div>
          <h1>
            Intelligence, <em>without exposure.</em>
          </h1>
          <p>
            Inspect, redact, and route every model request through a private gateway you control.
          </p>
        </div>
        <div className="hero-mark">
          <Shield size={54} />
          <span>AEGIS / 01</span>
        </div>
      </section>
      <section className="stats">
        <article>
          <span className="stat-label">
            <Activity size={15} /> GATEWAY STATUS
          </span>
          <strong className="status-text">Operational</strong>
          <small>Bound to loopback · no probes</small>
        </article>
        <article>
          <span className="stat-label">
            <Waypoints size={15} /> ROUTES
          </span>
          <strong>
            Passive <small className="healthy">routing</small>
          </strong>
          <small>Observed latency and status</small>
        </article>
        <article>
          <span className="stat-label">TODAY’S USAGE</span>
          <strong className="tabular">$0.0000</strong>
          <small>Budget alerts enabled</small>
        </article>
      </section>
      <section className="playground">
        <div className="panel-head">
          <div>
            <span className="eyebrow">LIVE PLAYGROUND</span>
            <h2>Scrubber preview</h2>
          </div>
          <span className="secure-tag">● LOCAL ONLY</span>
        </div>
        <p>
          Personal data is replaced before requests leave your machine, then rehydrated on response.
        </p>
        <label htmlFor="prompt">PROMPT INPUT</label>
        <textarea id="prompt" value={input} onChange={(event) => setInput(event.target.value)} />
        <div className="flow">
          <span>LOCAL SCRUBBER</span>
          <span className="flow-line" />
          <span className="flow-dot" />
        </div>
        <label>
          REDACTED PAYLOAD <span>· {scrubber.redactions.length} MATCHES</span>
        </label>
        <pre>{safe || 'Your sanitized payload appears here.'}</pre>
      </section>
      <section className="playground audit">
        <div className="panel-head">
          <div>
            <span className="eyebrow">LOCAL RECORDS</span>
            <h2>Audit activity</h2>
          </div>
          <div className="export-actions">
            <a href="/api/export?format=csv">
              <Download size={14} /> CSV
            </a>
            <a href="/api/export?format=jsonl">
              <Download size={14} /> JSONL
            </a>
          </div>
        </div>
        <div className="audit-controls">
          <label className="search-box">
            <Search size={15} />
            <input
              aria-label="Search audit"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search audit"
            />
          </label>
          <select
            aria-label="Filter audit"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option value="all">All activity</option>
            <option value="active">Active</option>
          </select>
        </div>
        <div className="audit-table">
          <div className="audit-row audit-header">
            <span>TIME</span>
            <span>ROUTE</span>
            <span>STATUS</span>
            <span>DETAIL</span>
          </div>
          {visibleRows.map((row) => (
            <div className="audit-row" key={row.route}>
              <span>{row.at}</span>
              <span>{row.route}</span>
              <span className="healthy">{row.status}</span>
              <span>{row.detail}</span>
            </div>
          ))}
        </div>
        <label htmlFor="rule-pattern">CUSTOM REDACTION REGEX</label>
        <input
          id="rule-pattern"
          className="rule-input"
          value={pattern}
          onChange={(event) => setPattern(event.target.value)}
        />
        <label htmlFor="rule-test">RULE TESTER</label>
        <textarea
          id="rule-test"
          value={testText}
          onChange={(event) => setTestText(event.target.value)}
        />
        <pre>{tester}</pre>
      </section>
      <footer>
        <span>
          AEGISGATEWAY <b>·</b> RUNS ON YOUR MACHINE
        </span>
        <span>PRIVACY IS A FEATURE, NOT A PROMISE.</span>
      </footer>
    </main>
  );
}
