#!/usr/bin/env node
// antibody-rca: a read-only MCP server (stdio) that gives Claude Code the evidence for a root-cause
// analysis before it writes a fix: metrics, logs, dashboards and recent deploys around the alert time.
//
// Zero dependencies, Node >= 22. Copy this file into your service repo (e.g. .antibody/) and describe
// where your evidence lives in .antibody/rca.json. Each source uses a backend:
//   metrics:    fixture | prometheus     (GET /api/v1/query_range)
//   logs:       fixture | elasticsearch  (POST /<index>/_search, read-only)
//   dashboards: fixture | grafana        (links only, no API calls)
//   changes:    fixture | git            (deploy records, or commits on HEAD in the window via git log)
// show_change reads one commit with git show (fixed arguments), so the RCA step needs no shell access.
// Fixture data is synthetic and uses minute offsets from the alert time, so it lines up with any incident.
//
// Env: ALERT_AT (ISO time of the alert, required for time-window tools), ANTIBODY_RCA_ROOT (repository root,
// default the working directory), ANTIBODY_RCA_CONFIG (default .antibody/rca.json, relative to the root), ANTIBODY_RCA_SCENARIO (fixture sub-directory, default "default").
// Never writes anything; HTTP backends only read.

import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const SERVER = { name: 'antibody-rca', version: '1.0.0' };
const PROTOCOL = '2025-06-18';
const MAX_TEXT = 20_000;
const MAX_MINUTES = 7 * 24 * 60;

const TOOLS = [
  {
    name: 'query_metrics',
    description: 'Metric series around the alert time (Prometheus query_range shape). Use a PromQL expression or a metric name.',
    inputSchema: {
      type: 'object',
      properties: {
        expr: { type: 'string', description: 'PromQL expression or metric name' },
        minutes_before: { type: 'integer', minimum: 1, default: 60 },
        minutes_after: { type: 'integer', minimum: 0, default: 15 },
      },
      required: ['expr'],
    },
  },
  {
    name: 'search_logs',
    description: 'Log lines matching a query in the window before the alert, newest first (Elasticsearch hits shape).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to match (fixture: case-insensitive substring; elasticsearch: query_string)' },
        minutes_before: { type: 'integer', minimum: 1, default: 60 },
        size: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_dashboard',
    description: "The service's dashboard panels, with links scoped to the incident window (Grafana).",
    inputSchema: { type: 'object', properties: { service: { type: 'string' } }, required: [] },
  },
  {
    name: 'show_change',
    description: 'One commit from this repository: subject, files changed and the patch (git show, read-only). Use the sha from recent_changes.',
    inputSchema: { type: 'object', properties: { sha: { type: 'string', description: '7-40 hex characters' } }, required: ['sha'] },
  },
  {
    name: 'recent_changes',
    description: 'Deploys of this service in the window before the alert: version, commit SHA and subject. Use git show <sha> to read a change.',
    inputSchema: { type: 'object', properties: { minutes_before: { type: 'integer', minimum: 1, default: 180 } }, required: [] },
  },
];

// ---------- config ----------

const inside = (root, p) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** Load and validate rca.json. Fixture paths must stay inside the repo root. */
export const loadConfig = (configPath, root, scenario = 'default') => {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(scenario)) throw new Error(`bad scenario name: ${scenario}`);
  const realRoot = realpathSync(root);
  const raw = JSON.parse(readFileSync(resolve(realRoot, configPath), 'utf8'));
  const fixtures = resolve(realRoot, String(raw.fixtures ?? '.antibody/rca-data'), scenario);
  if (!inside(realRoot, fixtures)) throw new Error('fixtures path must be inside the repository');
  const source = (name, allowed) => {
    const s = raw[name] ?? { backend: 'fixture' };
    if (!allowed.includes(s.backend)) throw new Error(`${name}.backend must be one of ${allowed.join(', ')}`);
    if (!['fixture', 'git'].includes(s.backend) && !/^https?:\/\//.test(String(s.url ?? ''))) throw new Error(`${name}.url must be an http(s) URL`);
    return s;
  };
  return {
    service: String(raw.service ?? 'unknown'),
    fixtures,
    metrics: source('metrics', ['fixture', 'prometheus']),
    logs: source('logs', ['fixture', 'elasticsearch']),
    dashboards: source('dashboards', ['fixture', 'grafana']),
    changes: source('changes', ['fixture', 'git']),
    root: realRoot,
  };
};

const readFixture = (ctx, file) => {
  const p = resolve(ctx.config.fixtures, file);
  if (!inside(ctx.config.fixtures, p)) throw new Error('bad fixture file');
  return JSON.parse(readFileSync(p, 'utf8'));
};

// ---------- helpers ----------

const alertTime = (ctx) => {
  const t = Date.parse(ctx.alertAt ?? '');
  if (Number.isNaN(t)) throw new Error('ALERT_AT is not set to an ISO time; cannot place the incident window');
  return t;
};

const minutes = (v, dflt) => {
  const n = v === undefined ? dflt : Number(v);
  if (!Number.isInteger(n) || n < 0 || n > MAX_MINUTES) throw new Error(`minutes must be an integer between 0 and ${MAX_MINUTES}`);
  return n;
};

const iso = (ms) => new Date(ms).toISOString();
const at = (alertMs, offsetMin) => alertMs + offsetMin * 60_000;

const authHeaders = (src, env) => {
  if (!src.tokenEnv) return {};
  const token = env[src.tokenEnv];
  if (!token) throw new Error(`env var ${src.tokenEnv} (token for ${src.backend}) is not set`);
  return { authorization: `${src.authScheme ?? 'Bearer'} ${token}` };
};

const fetchJson = async (ctx, url, init) => {
  const res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
  return res.json();
};

// ---------- tools ----------

const queryMetrics = async (args, ctx) => {
  const expr = String(args.expr ?? '').trim();
  if (!expr || expr.length > 1000) throw new Error('expr is required (max 1000 chars)');
  const alertMs = alertTime(ctx);
  const from = alertMs - minutes(args.minutes_before, 60) * 60_000;
  const to = alertMs + minutes(args.minutes_after, 15) * 60_000;
  const src = ctx.config.metrics;
  if (src.backend === 'prometheus') {
    const q = new URLSearchParams({ query: expr, start: String(from / 1000), end: String(to / 1000), step: '60' });
    const body = await fetchJson(ctx, `${src.url.replace(/\/$/, '')}/api/v1/query_range?${q}`, { headers: authHeaders(src, ctx.env) });
    return { window: { from: iso(from), to: iso(to) }, result: body?.data?.result ?? [] };
  }
  const { series = [] } = readFixture(ctx, 'metrics.json');
  const needle = expr.toLowerCase();
  const hits = series.filter((s) => needle.includes(String(s.name).toLowerCase()) || String(s.name).toLowerCase().includes(needle));
  if (hits.length === 0) return { window: { from: iso(from), to: iso(to) }, result: [], available_metrics: series.map((s) => s.name) };
  return {
    window: { from: iso(from), to: iso(to) },
    result: hits.map((s) => ({
      metric: { __name__: s.name, ...(s.labels ?? {}) },
      unit: s.unit,
      values: s.points.map(([off, v]) => [at(alertMs, off), v]).filter(([t]) => t >= from && t <= to).map(([t, v]) => [iso(t), v]),
    })),
  };
};

const searchLogs = async (args, ctx) => {
  const query = String(args.query ?? '').trim();
  if (!query || query.length > 500) throw new Error('query is required (max 500 chars)');
  const size = Math.min(Math.max(Number(args.size ?? 20) | 0, 1), 200);
  const alertMs = alertTime(ctx);
  const from = alertMs - minutes(args.minutes_before, 60) * 60_000;
  const to = alertMs + 5 * 60_000;
  const src = ctx.config.logs;
  if (src.backend === 'elasticsearch') {
    const body = await fetchJson(ctx, `${src.url.replace(/\/$/, '')}/${encodeURIComponent(src.index ?? '*')}/_search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders(src, ctx.env) },
      body: JSON.stringify({
        size,
        sort: [{ '@timestamp': 'desc' }],
        query: { bool: { must: [{ query_string: { query } }], filter: [{ range: { '@timestamp': { gte: iso(from), lte: iso(to) } } }] } },
      }),
    });
    return { window: { from: iso(from), to: iso(to) }, total: body?.hits?.total?.value ?? null, hits: (body?.hits?.hits ?? []).map((h) => h._source) };
  }
  const { hits = [] } = readFixture(ctx, 'logs.json');
  const terms = query.toLowerCase().split(/\s+(?:or|\|\|)\s+|\s*\|\s*/).filter(Boolean);
  const matched = hits
    .map((h) => ({ ...h, t: at(alertMs, h.offsetMin) }))
    .filter((h) => h.t >= from && h.t <= to)
    .filter((h) => terms.some((term) => JSON.stringify([h.message, h.level, h.fields ?? {}]).toLowerCase().includes(term)))
    .sort((a, b) => b.t - a.t);
  return {
    window: { from: iso(from), to: iso(to) },
    total: matched.length,
    hits: matched.slice(0, size).map(({ t, offsetMin: _o, ...rest }) => ({ '@timestamp': iso(t), service: ctx.config.service, ...rest })),
  };
};

const getDashboard = async (args, ctx) => {
  const alertMs = alertTime(ctx);
  const range = `from=${alertMs - 3 * 3600_000}&to=${alertMs + 1800_000}`;
  const src = ctx.config.dashboards;
  const service = String(args.service ?? ctx.config.service);
  if (src.backend === 'grafana') {
    const base = src.url.replace(/\/$/, '');
    return { service, panels: (src.dashboards ?? []).map((d) => ({ title: d.title, url: `${base}/d/${encodeURIComponent(d.uid)}?var-service=${encodeURIComponent(service)}&${range}` })) };
  }
  const { panels = [] } = readFixture(ctx, 'dashboards.json');
  return { service, panels: panels.map((p) => ({ ...p, url: `${p.url}${p.url.includes('?') ? '&' : '?'}${range}` })) };
};

const recentChanges = async (args, ctx) => {
  const alertMs = alertTime(ctx);
  const from = alertMs - minutes(args.minutes_before, 180) * 60_000;
  if (ctx.config.changes.backend === 'git') {
    const out = await new Promise((ok, ko) =>
      execFile('git', ['log', `--since=${iso(from)}`, `--until=${iso(alertMs)}`, '--format=%H%x1f%cI%x1f%s', '-n', '50'], { cwd: ctx.config.root }, (e, so) => (e ? ko(e) : ok(so))),
    );
    const commits = String(out).split('\n').filter(Boolean).map((l) => { const [sha, committedAt, subject] = l.split('\x1f'); return { committedAt, sha, subject }; });
    return { window: { from: iso(from), to: iso(alertMs) }, source: 'git log (commit time, not deploy time)', commits };
  }
  const { deploys = [] } = readFixture(ctx, 'deploys.json');
  return {
    window: { from: iso(from), to: iso(alertMs) },
    deploys: deploys
      .map((d) => ({ ...d, t: at(alertMs, d.offsetMin) }))
      .filter((d) => d.t >= from && d.t <= alertMs)
      .sort((a, b) => b.t - a.t)
      .map(({ t, offsetMin: _o, ...rest }) => ({ deployedAt: iso(t), ...rest })),
  };
};

const MAX_PATCH = 15_000;

/** git show with fixed arguments: the sha is validated and no option can be injected (so no --output). */
const showChange = async (args, ctx) => {
  const sha = String(args.sha ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error('sha must be 7-40 hex characters');
  const out = await new Promise((ok, ko) =>
    execFile('git', ['show', '--no-ext-diff', '--no-color', '--stat', '--patch', '--format=commit %H%nAuthor date: %aI%nSubject: %s%n', sha, '--'],
      { cwd: ctx.config.root, maxBuffer: 4 * 1024 * 1024 }, (e, so) => (e ? ko(new Error(`git show ${sha} failed`)) : ok(String(so)))),
  );
  return out.length > MAX_PATCH ? `${out.slice(0, MAX_PATCH)}\n…(patch truncated)` : out;
};

const HANDLERS = { query_metrics: queryMetrics, search_logs: searchLogs, get_dashboard: getDashboard, show_change: showChange, recent_changes: recentChanges };

// ---------- JSON-RPC ----------

const text = (value) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n…(truncated)` : s;
};

/** Handle one JSON-RPC message. Returns the response, or null for notifications. */
export const handleRequest = async (msg, ctx) => {
  const id = msg !== null && typeof msg === 'object' ? msg.id : undefined;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'invalid request');
  if (msg.id === undefined) return null; // notification (e.g. notifications/initialized)
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: msg.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const handler = HANDLERS[msg.params?.name];
      if (!handler) return fail(-32602, `unknown tool: ${msg.params?.name}`);
      try {
        if (ctx.configError) throw new Error(`rca config: ${ctx.configError}`);
        return reply({ content: [{ type: 'text', text: text(await handler(msg.params?.arguments ?? {}, ctx)) }] });
      } catch (error) {
        return reply({ content: [{ type: 'text', text: error instanceof Error ? error.message : 'tool failed' }], isError: true });
      }
    }
    default:
      return fail(-32601, `method not found: ${msg.method}`);
  }
};

export const createContext = ({ env = process.env, root = env.ANTIBODY_RCA_ROOT || process.cwd(), fetchImpl = globalThis.fetch } = {}) => {
  const ctx = { env, alertAt: env.ALERT_AT, fetch: fetchImpl, config: null, configError: null };
  try {
    ctx.config = loadConfig(env.ANTIBODY_RCA_CONFIG ?? '.antibody/rca.json', root, env.ANTIBODY_RCA_SCENARIO || 'default');
  } catch (error) {
    ctx.configError = error instanceof Error ? error.message : 'unreadable';
  }
  return ctx;
};

const main = () => {
  const ctx = createContext();
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      return;
    }
    const res = await handleRequest(msg, ctx);
    if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
  });
};

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
