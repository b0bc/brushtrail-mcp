import { z } from 'zod';
import { envInt, envOpt, envStr } from '../config.js';
import { humanDuration, requestJson, UpstreamError, unixToIso } from '../http.js';
import { defineTool, type Pack } from './types.js';

/**
 * Zabbix pack: read-only access through the Zabbix JSON-RPC API.
 *
 * Env:
 *   ZABBIX_URL        https://zabbix.example.lan  (or the full .../api_jsonrpc.php URL)
 *   ZABBIX_TOKEN      API token for a read-only user (Users > API tokens)
 *   ZABBIX_AUTH_MODE  header (Zabbix 6.4+/7.x, default) or body (older: token in the "auth" field)
 *   ZABBIX_TIMEOUT_MS request timeout, default 15000
 *
 * Only *.get and apiinfo.version methods are ever called.
 */

const SEVERITIES = ['not_classified', 'information', 'warning', 'average', 'high', 'disaster'] as const;
type SeverityName = (typeof SEVERITIES)[number];
const severitySchema = z.enum(SEVERITIES);
const severityName = (n: string | number): SeverityName => SEVERITIES[Number(n)] ?? 'not_classified';
const severitiesFrom = (min: SeverityName): number[] => SEVERITIES.map((_, i) => i).filter((i) => i >= SEVERITIES.indexOf(min));

const VALUE_TYPES: Record<string, string> = { '0': 'float', '1': 'character', '2': 'log', '3': 'unsigned', '4': 'text', '5': 'binary' };
const INTERFACE_TYPES: Record<string, string> = { '1': 'agent', '2': 'snmp', '3': 'ipmi', '4': 'jmx' };
const AVAILABILITY: Record<string, string> = { '0': 'unknown', '1': 'available', '2': 'unavailable' };

const ALLOWED_METHOD = /^([a-z]+\.get|apiinfo\.version)$/;

class ZabbixClient {
  private readonly url: string;
  private id = 0;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly authMode: 'header' | 'body',
    private readonly timeoutMs: number,
  ) {
    const trimmed = baseUrl.replace(/\/+$/, '');
    this.url = trimmed.endsWith('api_jsonrpc.php') ? trimmed : `${trimmed}/api_jsonrpc.php`;
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!ALLOWED_METHOD.test(method)) throw new Error(`Refusing non-read Zabbix method ${method}`);
    const needsAuth = method !== 'apiinfo.version';
    const body: Record<string, unknown> = { jsonrpc: '2.0', method, params, id: ++this.id };
    const headers: Record<string, string> = { 'content-type': 'application/json-rpc' };
    if (needsAuth && this.authMode === 'header') headers.authorization = `Bearer ${this.token}`;
    if (needsAuth && this.authMode === 'body') body.auth = this.token;

    const res = await requestJson<{ result?: T; error?: { message: string; data?: string } }>(this.url, {
      method: 'POST',
      headers,
      body,
      timeoutMs: this.timeoutMs,
      service: 'Zabbix',
    });
    if (res.error) {
      throw new UpstreamError(`Zabbix ${method} failed: ${res.error.message}${res.error.data ? ` (${res.error.data})` : ''}`);
    }
    return res.result as T;
  }

  /** Resolve a host by technical or visible name; exact match first, then substring. */
  async resolveHost(name: string): Promise<{ hostid: string; host: string; name: string }> {
    const fields = ['hostid', 'host', 'name'];
    for (const filterKey of ['host', 'name'] as const) {
      const exact = await this.call<any[]>('host.get', { output: fields, filter: { [filterKey]: [name] } });
      if (exact.length) return exact[0];
    }
    const fuzzy = await this.call<any[]>('host.get', {
      output: fields,
      search: { host: name, name },
      searchByAny: true,
      limit: 6,
    });
    if (fuzzy.length === 1) return fuzzy[0];
    if (fuzzy.length > 1) {
      throw new Error(`Host "${name}" is ambiguous; matches: ${fuzzy.map((h) => h.name).join(', ')}. Use one of those names.`);
    }
    throw new Error(`No Zabbix host matches "${name}". Use zabbix_hosts to list hosts.`);
  }

  async hostIdsMatching(search: string): Promise<string[]> {
    const hosts = await this.call<any[]>('host.get', {
      output: ['hostid'],
      search: { host: search, name: search },
      searchByAny: true,
      searchWildcardsEnabled: true,
    });
    return hosts.map((h) => h.hostid);
  }
}

export function createZabbixPack(): Pack {
  const client = new ZabbixClient(
    envStr('ZABBIX_URL'),
    envStr('ZABBIX_TOKEN'),
    (envOpt('ZABBIX_AUTH_MODE') ?? 'header') === 'body' ? 'body' : 'header',
    envInt('ZABBIX_TIMEOUT_MS', 15_000, 1_000, 120_000),
  );

  const problems = defineTool({
    name: 'zabbix_problems',
    title: 'Current Zabbix problems',
    description:
      'Lists unresolved Zabbix problems (what is wrong right now), newest first, with host, severity, age and tags. Start here for "what is alerting".',
    input: z.object({
      min_severity: severitySchema.default('warning').describe('Lowest severity to include'),
      host: z.string().optional().describe('Only problems on hosts whose name contains this text (wildcards * allowed)'),
      include_acknowledged: z.boolean().default(true),
      include_suppressed: z.boolean().default(false).describe('Include problems suppressed by maintenance'),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    handler: async (args) => {
      const params: Record<string, unknown> = {
        output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged', 'suppressed'],
        selectTags: ['tag', 'value'],
        severities: severitiesFrom(args.min_severity),
        recent: false,
        sortfield: ['eventid'],
        sortorder: 'DESC',
        limit: args.limit,
      };
      if (!args.include_acknowledged) params.acknowledged = false;
      if (!args.include_suppressed) params.suppressed = false;
      if (args.host) {
        const hostids = await client.hostIdsMatching(args.host);
        if (!hostids.length) return { count: 0, problems: [], note: `No hosts match "${args.host}"` };
        params.hostids = hostids;
      }
      const rows = await client.call<any[]>('problem.get', params);
      const hostsByTrigger = await triggerHosts(client, rows.map((r) => r.objectid));
      const now = Date.now();
      return {
        count: rows.length,
        problems: rows.map((p) => ({
          eventid: p.eventid,
          problem: p.name,
          severity: severityName(p.severity),
          hosts: hostsByTrigger.get(p.objectid) ?? [],
          started: unixToIso(p.clock),
          age: humanDuration(now - Number(p.clock) * 1000),
          acknowledged: p.acknowledged === '1',
          suppressed: p.suppressed === '1',
          tags: (p.tags ?? []).map((t: any) => (t.value ? `${t.tag}:${t.value}` : t.tag)),
        })),
      };
    },
  });

  const recentEvents = defineTool({
    name: 'zabbix_recent_events',
    title: 'Recent Zabbix problem events',
    description:
      'Problem events that started in the last N hours, including ones that have since resolved, with how long each lasted. Use for "what happened overnight" or flapping checks.',
    input: z.object({
      hours: z.number().min(0.25).max(24 * 31).default(24),
      min_severity: severitySchema.default('warning'),
      host: z.string().optional().describe('Only events on hosts whose name contains this text'),
      limit: z.number().int().min(1).max(300).default(100),
    }),
    handler: async (args) => {
      const params: Record<string, unknown> = {
        output: ['eventid', 'clock', 'name', 'severity', 'acknowledged', 'r_eventid'],
        source: 0,
        object: 0,
        value: 1,
        time_from: Math.floor(Date.now() / 1000 - args.hours * 3600),
        severities: severitiesFrom(args.min_severity),
        selectHosts: ['name'],
        sortfield: ['clock', 'eventid'],
        sortorder: 'DESC',
        limit: args.limit,
      };
      if (args.host) {
        const hostids = await client.hostIdsMatching(args.host);
        if (!hostids.length) return { count: 0, events: [], note: `No hosts match "${args.host}"` };
        params.hostids = hostids;
      }
      const events = await client.call<any[]>('event.get', params);
      const recoveryIds = events.map((e) => e.r_eventid).filter((id) => id && id !== '0');
      const recoveries = recoveryIds.length
        ? await client.call<any[]>('event.get', { output: ['eventid', 'clock'], eventids: recoveryIds })
        : [];
      const recoveredAt = new Map(recoveries.map((r) => [r.eventid, Number(r.clock)]));
      const now = Date.now() / 1000;
      return {
        window_hours: args.hours,
        count: events.length,
        events: events.map((e) => {
          const end = recoveredAt.get(e.r_eventid);
          return {
            eventid: e.eventid,
            problem: e.name,
            severity: severityName(e.severity),
            hosts: (e.hosts ?? []).map((h: any) => h.name),
            started: unixToIso(e.clock),
            status: end ? 'resolved' : 'ongoing',
            resolved: end ? unixToIso(end) : undefined,
            duration: humanDuration(((end ?? now) - Number(e.clock)) * 1000),
            acknowledged: e.acknowledged === '1',
          };
        }),
      };
    },
  });

  const hosts = defineTool({
    name: 'zabbix_hosts',
    title: 'Zabbix hosts',
    description:
      'Lists monitored hosts with status, maintenance, groups and interface availability (agent/SNMP reachable or not). Filter by name or host group.',
    input: z.object({
      search: z.string().optional().describe('Text to match in host name (wildcards * allowed)'),
      group: z.string().optional().describe('Exact host group name'),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    handler: async (args) => {
      const params: Record<string, unknown> = {
        output: ['hostid', 'host', 'name', 'status', 'maintenance_status'],
        selectInterfaces: ['type', 'ip', 'dns', 'port', 'available', 'error'],
        selectHostGroups: ['name'],
        sortfield: 'name',
        limit: args.limit,
      };
      if (args.search) {
        params.search = { host: args.search, name: args.search };
        params.searchByAny = true;
        params.searchWildcardsEnabled = true;
      }
      if (args.group) {
        const groups = await client.call<any[]>('hostgroup.get', { output: ['groupid'], filter: { name: [args.group] } });
        if (!groups.length) return { count: 0, hosts: [], note: `No host group named "${args.group}"` };
        params.groupids = groups.map((g) => g.groupid);
      }
      const rows = await client.call<any[]>('host.get', params);
      return {
        count: rows.length,
        hosts: rows.map((h) => ({
          hostid: h.hostid,
          name: h.name,
          technical_name: h.host !== h.name ? h.host : undefined,
          enabled: h.status === '0',
          in_maintenance: h.maintenance_status === '1',
          groups: (h.hostgroups ?? []).map((g: any) => g.name),
          interfaces: (h.interfaces ?? []).map((i: any) => ({
            type: INTERFACE_TYPES[i.type] ?? i.type,
            address: i.dns || i.ip,
            port: i.port,
            availability: AVAILABILITY[i.available] ?? i.available,
            error: i.error || undefined,
          })),
        })),
      };
    },
  });

  const hostItems = defineTool({
    name: 'zabbix_host_items',
    title: 'Items (metrics) on a host',
    description:
      'Lists the items (metrics) on one host with their latest value, so you can find an itemid for zabbix_item_history. Filter by text in the item name or key.',
    input: z.object({
      host: z.string().describe('Host name (visible or technical)'),
      search: z.string().optional().describe('Text to match in item name or key, e.g. "cpu", "disk", "tank"'),
      limit: z.number().int().min(1).max(300).default(50),
    }),
    handler: async (args) => {
      const host = await client.resolveHost(args.host);
      const params: Record<string, unknown> = {
        output: ['itemid', 'name', 'key_', 'lastvalue', 'lastclock', 'units', 'value_type', 'state', 'error', 'status'],
        hostids: [host.hostid],
        sortfield: 'name',
        limit: args.limit,
      };
      if (args.search) {
        params.search = { name: args.search, key_: args.search };
        params.searchByAny = true;
      }
      const items = await client.call<any[]>('item.get', params);
      return {
        host: host.name,
        count: items.length,
        items: items.map((i) => ({
          itemid: i.itemid,
          name: i.name,
          key: i.key_,
          last_value: i.lastclock !== '0' ? `${i.lastvalue}${cleanUnits(i.units) ? ` ${cleanUnits(i.units)}` : ''}` : null,
          last_checked: i.lastclock !== '0' ? unixToIso(i.lastclock) : null,
          value_type: VALUE_TYPES[i.value_type] ?? i.value_type,
          enabled: i.status === '0',
          supported: i.state === '0',
          error: i.error || undefined,
        })),
      };
    },
  });

  const itemHistory = defineTool({
    name: 'zabbix_item_history',
    title: 'Metric history for an item',
    description:
      'Returns the values of one item over the last N hours plus a min/max/avg summary for numeric items. Falls back to hourly trends when raw history has expired. Get the itemid from zabbix_host_items.',
    input: z.object({
      itemid: z.string().regex(/^\d+$/).describe('Item ID from zabbix_host_items'),
      hours: z.number().min(0.25).max(24 * 365).default(6),
      limit: z.number().int().min(1).max(2000).default(200).describe('Max data points returned (newest first)'),
    }),
    handler: async (args) => {
      const [item] = await client.call<any[]>('item.get', {
        output: ['itemid', 'name', 'key_', 'units', 'value_type'],
        itemids: [args.itemid],
        selectHosts: ['name'],
      });
      if (!item) throw new Error(`No item with id ${args.itemid}`);
      const timeFrom = Math.floor(Date.now() / 1000 - args.hours * 3600);
      const numeric = item.value_type === '0' || item.value_type === '3';
      const header = {
        item: item.name,
        key: item.key_,
        host: item.hosts?.[0]?.name,
        units: cleanUnits(item.units) || undefined,
        window_hours: args.hours,
      };

      const history = await client.call<any[]>('history.get', {
        output: 'extend',
        history: Number(item.value_type),
        itemids: [item.itemid],
        time_from: timeFrom,
        sortfield: 'clock',
        sortorder: 'DESC',
        limit: args.limit,
      });

      if (history.length || !numeric) {
        const points = history.map((h) => ({ time: unixToIso(h.clock), value: numeric ? Number(h.value) : h.value }));
        return { ...header, source: 'history', ...(numeric ? { summary: summarize(points.map((p) => p.value as number)) } : {}), count: points.length, points };
      }

      // Raw history may have aged out (history period shorter than trends); use hourly trends.
      const trends = await client.call<any[]>('trend.get', {
        output: ['clock', 'num', 'value_min', 'value_avg', 'value_max'],
        itemids: [item.itemid],
        time_from: timeFrom,
        limit: args.limit,
      });
      const rows = trends
        .sort((a, b) => Number(b.clock) - Number(a.clock))
        .map((t) => ({ hour: unixToIso(t.clock), min: Number(t.value_min), avg: Number(t.value_avg), max: Number(t.value_max) }));
      return {
        ...header,
        source: 'trends (hourly)',
        summary: rows.length
          ? {
              min: Math.min(...rows.map((r) => r.min)),
              max: Math.max(...rows.map((r) => r.max)),
              avg: round(rows.reduce((s, r) => s + r.avg, 0) / rows.length),
            }
          : undefined,
        count: rows.length,
        points: rows,
      };
    },
  });

  const triggers = defineTool({
    name: 'zabbix_triggers',
    title: 'Zabbix triggers',
    description:
      'Lists triggers (alert rules), by default only those currently in PROBLEM state, with severity and when they last changed. Set only_problem=false to see all triggers on a host, e.g. to check what is being alerted on.',
    input: z.object({
      host: z.string().optional().describe('Host name (visible or technical)'),
      only_problem: z.boolean().default(true),
      min_severity: severitySchema.default('not_classified'),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    handler: async (args) => {
      const params: Record<string, unknown> = {
        output: ['triggerid', 'description', 'priority', 'value', 'lastchange', 'state', 'error', 'status'],
        expandDescription: true,
        selectHosts: ['name'],
        monitored: true,
        min_severity: SEVERITIES.indexOf(args.min_severity),
        sortfield: 'lastchange',
        sortorder: 'DESC',
        limit: args.limit,
      };
      if (args.only_problem) params.filter = { value: 1 };
      if (args.host) params.hostids = [(await client.resolveHost(args.host)).hostid];
      const rows = await client.call<any[]>('trigger.get', params);
      const now = Date.now();
      return {
        count: rows.length,
        triggers: rows.map((t) => ({
          triggerid: t.triggerid,
          trigger: t.description,
          severity: severityName(t.priority),
          state: t.value === '1' ? 'PROBLEM' : 'OK',
          hosts: (t.hosts ?? []).map((h: any) => h.name),
          last_change: t.lastchange !== '0' ? unixToIso(t.lastchange) : null,
          since: t.lastchange !== '0' ? humanDuration(now - Number(t.lastchange) * 1000) : null,
          unsupported: t.state === '1' ? t.error || true : undefined,
        })),
      };
    },
  });

  return {
    name: 'zabbix',
    tools: [problems, recentEvents, hosts, hostItems, itemHistory, triggers],
    check: async () => {
      const version = await client.call<string>('apiinfo.version');
      const hostCount = await client.call<string>('host.get', { countOutput: true });
      return { api_version: version, visible_hosts: Number(hostCount) };
    },
  };
}

async function triggerHosts(client: ZabbixClient, triggerIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const unique = [...new Set(triggerIds)];
  if (!unique.length) return map;
  const rows = await client.call<any[]>('trigger.get', {
    output: ['triggerid'],
    triggerids: unique,
    selectHosts: ['name'],
  });
  for (const t of rows) map.set(t.triggerid, (t.hosts ?? []).map((h: any) => h.name));
  return map;
}

/** Zabbix prefixes units with "!" to disable unit conversion; strip it for display. */
function cleanUnits(units: string | undefined): string {
  return (units ?? '').replace(/^!/, '');
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function summarize(values: number[]) {
  if (!values.length) return undefined;
  return {
    latest: values[0],
    min: Math.min(...values),
    max: Math.max(...values),
    avg: round(values.reduce((s, v) => s + v, 0) / values.length),
  };
}
