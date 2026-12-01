import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Fake Zabbix and Elasticsearch APIs, just enough to exercise every tool. */

export const ZABBIX_TOKEN = 'zbx-test-token-0123456789abcdef';
export const ES_API_KEY = 'ZXMtdGVzdC1rZXk6c2VjcmV0';

async function readBody(req: IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

const now = () => Math.floor(Date.now() / 1000);

export async function startMockZabbix() {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const { method, params, id } = body;
    calls.push(method);
    const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: '2.0', result, id }));
    if (method !== 'apiinfo.version' && req.headers.authorization !== `Bearer ${ZABBIX_TOKEN}`) {
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32602, message: 'Invalid params.', data: 'Not authorized.' }, id }));
      return;
    }
    switch (method) {
      case 'apiinfo.version':
        return reply('7.0.5');
      case 'host.get':
        if (params.countOutput) return reply('3');
        if (params.filter?.host?.[0] === 'h2o-pi' || params.filter?.name?.[0] === 'h2o-pi') {
          return reply([{ hostid: '10101', host: 'h2o-pi', name: 'h2o-pi' }]);
        }
        if (params.filter) return reply([]);
        if (params.search && params.output?.length === 1) return reply([{ hostid: '10101' }]);
        return reply([
          {
            hostid: '10101', host: 'h2o-pi', name: 'h2o-pi', status: '0', maintenance_status: '0',
            hostgroups: [{ name: 'Raspberry Pi' }],
            interfaces: [{ type: '1', ip: '10.0.0.50', dns: '', port: '10050', available: '1', error: '' }],
          },
          {
            hostid: '10102', host: 'fw01', name: 'FortiGate', status: '0', maintenance_status: '0',
            hostgroups: [{ name: 'Network' }],
            interfaces: [{ type: '2', ip: '10.0.0.1', dns: '', port: '161', available: '2', error: 'Timeout' }],
          },
        ]);
      case 'hostgroup.get':
        return reply(params.filter?.name?.[0] === 'Network' ? [{ groupid: '7' }] : []);
      case 'problem.get':
        return reply([
          { eventid: '501', objectid: '9001', clock: String(now() - 7200), name: 'FortiGate SNMP unreachable', severity: '4', acknowledged: '0', suppressed: '0', tags: [{ tag: 'scope', value: 'availability' }] },
        ]);
      case 'trigger.get':
        if (params.triggerids) return reply([{ triggerid: '9001', hosts: [{ name: 'FortiGate' }] }]);
        return reply([{ triggerid: '9001', description: 'FortiGate SNMP unreachable', priority: '4', value: '1', lastchange: String(now() - 7200), state: '0', error: '', status: '0', hosts: [{ name: 'FortiGate' }] }]);
      case 'event.get':
        if (params.eventids) return reply([{ eventid: '601', clock: String(now() - 3000) }]);
        return reply([
          { eventid: '600', clock: String(now() - 3600), name: 'Tank level low', severity: '2', acknowledged: '0', r_eventid: '601', hosts: [{ name: 'h2o-pi' }] },
          { eventid: '501', clock: String(now() - 7200), name: 'FortiGate SNMP unreachable', severity: '4', acknowledged: '0', r_eventid: '0', hosts: [{ name: 'FortiGate' }] },
        ]);
      case 'item.get':
        if (params.itemids?.[0] === '30001') {
          return reply([{ itemid: '30001', name: 'Tank level', key_: 'tank.level', units: 'gal', value_type: '0', hosts: [{ name: 'h2o-pi' }] }]);
        }
        if (params.itemids?.[0] === '30002') {
          return reply([{ itemid: '30002', name: 'Pump runtime', key_: 'pump.runtime', units: 's', value_type: '3', hosts: [{ name: 'h2o-pi' }] }]);
        }
        return reply([
          { itemid: '30001', name: 'Tank level', key_: 'tank.level', lastvalue: '1342.5', lastclock: String(now() - 60), units: '!gal', value_type: '0', state: '0', error: '', status: '0' },
        ]);
      case 'history.get':
        if (params.itemids[0] === '30002') return reply([]);
        return reply([
          { clock: String(now() - 60), value: '1342.5' },
          { clock: String(now() - 120), value: '1350.0' },
          { clock: String(now() - 180), value: '1361.0' },
        ]);
      case 'trend.get':
        return reply([
          { clock: String(now() - 7200), num: '60', value_min: '10', value_avg: '20', value_max: '30' },
          { clock: String(now() - 3600), num: '60', value_min: '15', value_avg: '25', value_max: '40' },
        ]);
      default:
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: `Method ${method} not found` }, id }));
    }
  });
  const url = await listen(server);
  return { url, calls, close: () => server.close() };
}

export async function startMockElastic() {
  const requests: { method: string; path: string; body?: any }[] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : undefined;
    const path = req.url ?? '/';
    requests.push({ method: req.method ?? 'GET', path, body });
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `ApiKey ${ES_API_KEY}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { type: 'security_exception', reason: 'missing authentication credentials' } }));
      return;
    }
    const send = (v: unknown) => res.end(JSON.stringify(v));
    if (path === '/') return send({ cluster_name: 'test-cluster', version: { number: '8.15.0' } });
    if (path === '/_cluster/health') {
      return send({
        cluster_name: 'test-cluster', status: 'yellow', number_of_nodes: 3, number_of_data_nodes: 3,
        active_primary_shards: 10, active_shards: 19, relocating_shards: 0, initializing_shards: 0,
        unassigned_shards: 1, active_shards_percent_as_number: 95, number_of_pending_tasks: 0, task_max_waiting_in_queue_millis: 0,
      });
    }
    if (path.startsWith('/_cat/shards/')) {
      return send([
        { index: 'logs-app-2026.12.01', shard: '0', prirep: 'r', state: 'UNASSIGNED', 'unassigned.reason': 'NODE_LEFT', 'unassigned.for': '5m' },
        { index: 'logs-app-2026.12.01', shard: '0', prirep: 'p', state: 'STARTED' },
      ]);
    }
    if (path.startsWith('/_cat/nodes')) {
      return send([
        { name: 'es01', ip: '10.0.0.11', 'node.role': 'cdfhilmrstw', master: '*', 'heap.percent': '61', 'ram.percent': '92', cpu: '7', load_1m: '0.42', load_5m: '0.50', 'disk.used_percent': '71.3', 'disk.avail': '412gb', uptime: '12d' },
      ]);
    }
    if (path.startsWith('/_cat/indices/')) {
      return send([
        { index: 'logs-app-2026.12.01', health: 'yellow', status: 'open', 'docs.count': '120000', 'store.size': '524288000', pri: '1', rep: '1', 'creation.date.string': '2026-12-01T00:00:00.000Z' },
      ]);
    }
    if (path.includes('/_search')) {
      if (body.size === 0) {
        return send({
          timed_out: false,
          hits: { total: { value: 42, relation: 'eq' }, hits: [] },
          aggregations: {
            top_values: { sum_other_doc_count: 2, buckets: [{ key: 'web01', doc_count: 30 }, { key: 'web02', doc_count: 10 }] },
            over_time: { buckets: [{ key_as_string: '2026-12-01T14:00:00.000Z', doc_count: 20 }, { key_as_string: '2026-12-01T14:05:00.000Z', doc_count: 22 }] },
          },
        });
      }
      return send({
        timed_out: false,
        hits: {
          total: { value: 2, relation: 'eq' },
          hits: [
            { _index: 'logs-app-2026.12.01', _id: 'a1', _source: { '@timestamp': '2026-12-01T14:59:00Z', 'log.level': 'error', message: 'x'.repeat(5000) } },
            { _index: 'logs-app-2026.12.01', _id: 'a2', _source: { '@timestamp': '2026-12-01T14:58:00Z', 'log.level': 'error', message: 'disk full on /var' } },
          ],
        },
      });
    }
    res.statusCode = 404;
    send({ error: { type: 'not_found', reason: `no handler for ${path}` } });
  });
  const url = await listen(server);
  return { url, requests, close: () => server.close() };
}
