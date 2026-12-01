import { spawn, type ChildProcess } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ES_API_KEY, startMockElastic, startMockZabbix, ZABBIX_TOKEN } from './mocks.js';

/**
 * End-to-end: runs the real server against fake Zabbix/Elasticsearch APIs
 * and talks to it with the official MCP client (modern protocol) and with
 * raw 2025-era JSON-RPC (what mcp-remote / older clients send).
 */

const PORT = 39_123;
const URL_MCP = `http://127.0.0.1:${PORT}/mcp`;
const TOKEN_A = 'claude-token-aaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_B = 'holmes-token-bbbbbbbbbbbbbbbbbbbbbbbb';

let zbx: Awaited<ReturnType<typeof startMockZabbix>>;
let es: Awaited<ReturnType<typeof startMockElastic>>;
let proc: ChildProcess;
const stdout: string[] = [];

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${stdout.join('')}`);
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_MCP), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

function textOf(result: any): string {
  return result.content.map((c: any) => c.text).join('\n');
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result: any = await client.callTool({ name, arguments: args });
  const text = textOf(result);
  return { isError: Boolean(result.isError), text, json: result.isError ? undefined : JSON.parse(text) };
}

/** Raw 2025-era JSON-RPC POST; handles JSON or single-event SSE responses. */
async function legacyPost(body: unknown, token = TOKEN_A) {
  const r = await fetch(URL_MCP, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (r.headers.get('content-type')?.includes('text/event-stream')) {
    const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    return { status: r.status, json: JSON.parse(data[data.length - 1]) };
  }
  return { status: r.status, json: text ? JSON.parse(text) : undefined };
}

before(async () => {
  zbx = await startMockZabbix();
  es = await startMockElastic();
  // E2E_DIST=/path/to/built/app runs the compiled production build (dist/ + pruned node_modules) instead of the TS source.
  const dist = process.env.E2E_DIST;
  proc = spawn(process.execPath, dist ? ['dist/server.js'] : ['--import', 'tsx', 'src/server.ts'], {
    cwd: dist ?? process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      BIND_HOST: '127.0.0.1',
      MCP_TOKENS: `claude-desktop=${TOKEN_A},holmes=${TOKEN_B}`,
      PACKS: 'zabbix,elastic',
      ZABBIX_URL: zbx.url,
      ZABBIX_TOKEN,
      ELASTIC_URL: es.url,
      ELASTIC_API_KEY: ES_API_KEY,
      ELASTIC_INDEX_ALLOWLIST: 'logs-*',
      MAX_OUTPUT_CHARS: '20000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout!.on('data', (d) => stdout.push(d.toString()));
  proc.stderr!.on('data', (d) => stdout.push(d.toString()));
  await waitForHealth();
});

after(() => {
  proc?.kill('SIGTERM');
  zbx?.close();
  es?.close();
});

describe('auth', () => {
  test('rejects missing and wrong tokens with 401', async () => {
    const none = await fetch(URL_MCP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(none.status, 401);
    const wrong = await legacyPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'not-a-real-token-xxxxxxxxxxxxxxxx');
    assert.equal(wrong.status, 401);
  });

  test('docs page is public, lists every tool and leaks no secrets', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/docs`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    const html = await r.text();
    for (const name of ['zabbix_problems', 'zabbix_item_history', 'elastic_search', 'elastic_aggregate', 'homelab_check']) {
      assert.ok(html.includes(`id="${name}"`), `docs missing ${name}`);
    }
    assert.match(html, /min_severity/);
    assert.match(html, /reachable/);
    assert.match(html, /claude-desktop/);
    for (const secret of [TOKEN_A, TOKEN_B, ZABBIX_TOKEN, ES_API_KEY]) assert.ok(!html.includes(secret), 'secret in docs');
    assert.ok(!html.includes('127.0.0.1:' + new URL(process.env.npm_config_x ?? 'http://x').port + 'api_jsonrpc'));
    const root = await fetch(`http://127.0.0.1:${PORT}/`, { redirect: 'manual' });
    assert.equal(root.status, 302);
  });

  test('healthz is public and reveals nothing about backends', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    const body = await r.json();
    assert.deepEqual(Object.keys(body).sort(), ['status', 'version']);
  });
});

describe('modern client (SDK v2)', () => {
  let client: Client;
  before(async () => {
    client = await connect(TOKEN_A);
  });
  after(async () => {
    await client.close();
  });

  test('lists all tools, all marked read-only', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'elastic_aggregate', 'elastic_cluster_health', 'elastic_indices', 'elastic_nodes', 'elastic_search',
      'homelab_check',
      'zabbix_host_items', 'zabbix_hosts', 'zabbix_item_history', 'zabbix_problems', 'zabbix_recent_events', 'zabbix_triggers',
    ]);
    for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} readOnlyHint`);
  });

  test('homelab_check reports both backends', async () => {
    const r = await call(client, 'homelab_check');
    assert.equal(r.json.zabbix.ok, true);
    assert.equal(r.json.zabbix.api_version, '7.0.5');
    assert.equal(r.json.elastic.ok, true);
    assert.equal(r.json.elastic.status, 'yellow');
  });

  test('zabbix_problems maps hosts, severity and age', async () => {
    const r = await call(client, 'zabbix_problems', { min_severity: 'high' });
    assert.equal(r.json.count, 1);
    const p = r.json.problems[0];
    assert.equal(p.severity, 'high');
    assert.deepEqual(p.hosts, ['FortiGate']);
    assert.match(p.age, /^2h/);
    assert.deepEqual(p.tags, ['scope:availability']);
  });

  test('zabbix_recent_events shows resolved vs ongoing', async () => {
    const r = await call(client, 'zabbix_recent_events', { hours: 12 });
    const byId = Object.fromEntries(r.json.events.map((e: any) => [e.eventid, e]));
    assert.equal(byId['600'].status, 'resolved');
    assert.equal(byId['600'].duration, '10m');
    assert.equal(byId['501'].status, 'ongoing');
  });

  test('zabbix_hosts and group filter', async () => {
    const all = await call(client, 'zabbix_hosts');
    assert.equal(all.json.count, 2);
    const fw = all.json.hosts.find((h: any) => h.name === 'FortiGate');
    assert.equal(fw.interfaces[0].type, 'snmp');
    assert.equal(fw.interfaces[0].availability, 'unavailable');
    const none = await call(client, 'zabbix_hosts', { group: 'Nope' });
    assert.equal(none.json.count, 0);
  });

  test('zabbix_host_items + zabbix_item_history (history and trend fallback)', async () => {
    const items = await call(client, 'zabbix_host_items', { host: 'h2o-pi', search: 'tank' });
    assert.equal(items.json.items[0].itemid, '30001');
    assert.equal(items.json.items[0].last_value, '1342.5 gal');

    const hist = await call(client, 'zabbix_item_history', { itemid: '30001', hours: 1 });
    assert.equal(hist.json.source, 'history');
    assert.equal(hist.json.summary.latest, 1342.5);
    assert.equal(hist.json.summary.max, 1361);

    const trend = await call(client, 'zabbix_item_history', { itemid: '30002', hours: 48 });
    assert.equal(trend.json.source, 'trends (hourly)');
    assert.equal(trend.json.summary.max, 40);
  });

  test('zabbix_triggers', async () => {
    const r = await call(client, 'zabbix_triggers', { host: 'h2o-pi' });
    assert.equal(r.json.triggers[0].state, 'PROBLEM');
  });

  test('unknown host gives a helpful error, not a crash', async () => {
    const r = await call(client, 'zabbix_host_items', { host: 'does-not-exist' });
    assert.equal(r.isError, true);
    assert.match(r.text, /No Zabbix host matches|ambiguous/);
  });

  test('only read methods ever reach Zabbix', () => {
    for (const m of zbx.calls) assert.match(m, /^([a-z]+\.get|apiinfo\.version)$/);
  });

  test('elastic_cluster_health lists unassigned shards', async () => {
    const r = await call(client, 'elastic_cluster_health');
    assert.equal(r.json.status, 'yellow');
    assert.equal(r.json.unassigned.length, 1);
    assert.equal(r.json.unassigned[0].reason, 'NODE_LEFT');
  });

  test('elastic_nodes and elastic_indices', async () => {
    const nodes = await call(client, 'elastic_nodes');
    assert.equal(nodes.json.nodes[0].elected_master, true);
    const idx = await call(client, 'elastic_indices', { pattern: 'logs-app-*' });
    assert.equal(idx.json.indices[0].size, '500 MB');
  });

  test('elastic_search clips long fields and builds a time-bounded query', async () => {
    const r = await call(client, 'elastic_search', { index: 'logs-*', query: 'log.level:error', minutes: 30, size: 5 });
    assert.equal(r.json.returned, 2);
    assert.ok(r.json.hits[0].message.length < 1700);
    assert.match(r.json.hits[0].message, /more chars/);
    const sent = es.requests.filter((q) => q.path.includes('_search')).at(-1)!;
    assert.equal(sent.method, 'POST');
    assert.deepEqual(sent.body.query.bool.filter[0].range['@timestamp'].gte, 'now-30m');
    assert.equal(sent.body.query.bool.must[0].query_string.allow_leading_wildcard, false);
  });

  test('elastic_aggregate', async () => {
    const r = await call(client, 'elastic_aggregate', { index: 'logs-*', group_by: 'host.name', minutes: 60 });
    assert.equal(r.json.total, 42);
    assert.equal(r.json.top_values.buckets[0].value, 'web01');
    assert.equal(r.json.over_time.interval, '1m');
  });

  test('index allowlist blocks other indices, wildcards and exclusions', async () => {
    for (const index of ['*', 'secrets-*', 'log*', 'logs-*,-logs-x', '.security', 'remote:logs-x']) {
      const r = await call(client, 'elastic_search', { index });
      assert.equal(r.isError, true, `should reject ${index}`);
      assert.match(r.text, /allowlist|not allowed|invalid/i);
    }
  });

  test('elastic only ever receives GET or _search POSTs', () => {
    for (const q of es.requests) {
      assert.ok(q.method === 'GET' || (q.method === 'POST' && q.path.includes('/_search')), `${q.method} ${q.path}`);
    }
  });
});

describe('legacy 2025-era clients (mcp-remote / Claude Desktop)', () => {
  test('initialize, tools/list and tools/call work statelessly', async () => {
    const init = await legacyPost({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-remote', version: '0.1' } },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'homelab-mcp');
    assert.match(init.json.result.instructions, /Read-only/);

    const list = await legacyPost({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(list.json.result.tools.length, 12);

    const callRes = await legacyPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'zabbix_problems', arguments: {} } });
    const payload = JSON.parse(callRes.json.result.content[0].text);
    assert.equal(payload.problems[0].hosts[0], 'FortiGate');
  });
});

describe('isolation and audit', () => {
  test('concurrent clients with different tokens get their own results and audit identity', async () => {
    const [a, b] = await Promise.all([connect(TOKEN_A), connect(TOKEN_B)]);
    const runs = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? call(a, 'zabbix_item_history', { itemid: '30001', hours: 1 }).then((r) => ['a', r] as const)
          : call(b, 'elastic_aggregate', { index: 'logs-*', minutes: 60 }).then((r) => ['b', r] as const),
      ),
    );
    for (const [who, r] of runs) {
      if (who === 'a') assert.equal(r.json.item, 'Tank level');
      else assert.equal(r.json.total, 42);
    }
    await Promise.all([a.close(), b.close()]);
    await new Promise((r) => setTimeout(r, 200));
    const audits = stdout.join('').split('\n').filter((l) => l.includes('"audit":true')).map((l) => JSON.parse(l));
    assert.ok(audits.some((x) => x.client === 'holmes' && x.tool === 'elastic_aggregate'));
    assert.ok(audits.some((x) => x.client === 'claude-desktop' && x.tool === 'zabbix_item_history'));
    assert.ok(!audits.some((x) => x.client === 'holmes' && x.tool === 'zabbix_item_history'));
    // Secrets never appear in logs.
    const all = stdout.join('');
    for (const secret of [TOKEN_A, TOKEN_B, ZABBIX_TOKEN, ES_API_KEY]) assert.ok(!all.includes(secret), 'secret leaked to logs');
  });
});
