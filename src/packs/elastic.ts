import { z } from 'zod';
import { ConfigError, envInt, envList, envOpt, envStr } from '../config.js';
import { clipStrings, requestJson } from '../http.js';
import { log } from '../log.js';
import { defineTool, type Pack } from './types.js';

/**
 * Elasticsearch pack: read-only cluster and log access.
 *
 * Env:
 *   ELASTIC_URL              https://es01.example.lan:9200
 *   ELASTIC_API_KEY          base64 "encoded" API key (preferred), or
 *   ELASTIC_USERNAME / ELASTIC_PASSWORD
 *   ELASTIC_INDEX_ALLOWLIST  comma-separated index patterns the tools may touch,
 *                            e.g. "logs-*,filebeat-*". Default "*" (everything the key can read).
 *   ELASTIC_TIMEOUT_MS       default 30000
 *   ELASTIC_MAX_FIELD_CHARS  long string fields are clipped to this, default 1500
 *
 * Only GET requests and POST _search/_count are sent. Give the API key
 * read-only privileges (monitor + read on the allowed indices) anyway:
 * the key is the real security boundary, the allowlist is a second fence.
 */

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/**
 * Validates a requested index expression against the allowlist and returns
 * it URL-encoded. Each comma-separated part must be matched by an allowlist
 * glob *as a literal string*, so "logs-nginx-*" passes "logs-*" but "*" or
 * "log*" do not. Exclusions, remote clusters and system indices are refused
 * unless explicitly allowlisted.
 */
export function checkIndex(expr: string, allowlist: RegExp[], allowAll: boolean): string {
  const parts = expr.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new Error('index must not be empty');
  for (const part of parts) {
    if (/[\s/\\?#"<>|]/.test(part)) throw new Error(`Invalid index pattern "${part}"`);
    if (part.startsWith('-')) throw new Error(`Index exclusions are not allowed ("${part}")`);
    if (!allowAll) {
      if (!allowlist.some((re) => re.test(part))) {
        throw new Error(`Index "${part}" is outside ELASTIC_INDEX_ALLOWLIST`);
      }
    } else if (part.includes(':')) {
      throw new Error(`Cross-cluster index "${part}" is not allowed`);
    }
  }
  return parts.map(encodeURIComponent).join(',');
}

const timeFieldSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.@-]+$/)
  .default('@timestamp')
  .describe('Date field used for the time window');
const minutesSchema = z
  .number()
  .int()
  .min(1)
  .max(60 * 24 * 31)
  .default(60)
  .describe('Look back this many minutes from now');
const querySchema = z
  .string()
  .max(2000)
  .default('*')
  .describe('Lucene query_string syntax, e.g. log.level:error AND host.name:web01. "*" matches everything.');

function buildQuery(query: string, timeField: string, minutes: number) {
  const must = query.trim() && query.trim() !== '*'
    ? [{ query_string: { query, default_operator: 'AND', lenient: true, allow_leading_wildcard: false } }]
    : [];
  return {
    bool: {
      must,
      filter: [{ range: { [timeField]: { gte: `now-${minutes}m`, lte: 'now' } } }],
    },
  };
}

/** Picks a date_histogram interval that gives roughly 24-60 buckets. */
function histogramInterval(minutes: number): string {
  const steps: [number, string][] = [
    [60, '1m'], [180, '5m'], [720, '15m'], [1440, '30m'], [4320, '1h'], [10080, '3h'], [20160, '6h'], [Infinity, '1d'],
  ];
  return steps.find(([limit]) => minutes <= limit)![1];
}

export function createElasticPack(): Pack {
  const baseUrl = envStr('ELASTIC_URL').replace(/\/+$/, '');
  const apiKey = envOpt('ELASTIC_API_KEY');
  const username = envOpt('ELASTIC_USERNAME');
  const password = envOpt('ELASTIC_PASSWORD');
  let authHeader: string;
  if (apiKey) {
    authHeader = `ApiKey ${apiKey}`;
  } else if (username && password) {
    authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  } else {
    throw new ConfigError('Set ELASTIC_API_KEY (preferred) or ELASTIC_USERNAME and ELASTIC_PASSWORD');
  }
  const timeoutMs = envInt('ELASTIC_TIMEOUT_MS', 30_000, 1_000, 300_000);
  const maxFieldChars = envInt('ELASTIC_MAX_FIELD_CHARS', 1500, 100, 100_000);
  const allowPatterns = envList('ELASTIC_INDEX_ALLOWLIST', ['*']);
  const allowAll = allowPatterns.includes('*');
  const allowlist = allowPatterns.map(globToRegExp);
  if (allowAll) {
    log.warn('elastic_allowlist_open', {
      hint: 'ELASTIC_INDEX_ALLOWLIST is "*"; tools can read every index the API key can. Set e.g. ELASTIC_INDEX_ALLOWLIST=logs-*,filebeat-*',
    });
  }
  const scope = allowAll ? '*' : allowPatterns.map(encodeURIComponent).join(',');

  const es = <T = any>(method: 'GET' | 'POST', path: string, body?: unknown) =>
    requestJson<T>(`${baseUrl}${path}`, {
      method,
      headers: { authorization: authHeader },
      body,
      timeoutMs,
      service: 'Elasticsearch',
    });

  const clusterHealth = defineTool({
    name: 'elastic_cluster_health',
    title: 'Elasticsearch cluster health',
    description:
      'Cluster status (green/yellow/red), node counts, shard counts, pending tasks, and if any shards are unassigned, which ones and why.',
    input: z.object({}),
    handler: async () => {
      const health = await es('GET', '/_cluster/health');
      const result: Record<string, unknown> = {
        cluster: health.cluster_name,
        status: health.status,
        nodes: health.number_of_nodes,
        data_nodes: health.number_of_data_nodes,
        active_primary_shards: health.active_primary_shards,
        active_shards: health.active_shards,
        relocating_shards: health.relocating_shards,
        initializing_shards: health.initializing_shards,
        unassigned_shards: health.unassigned_shards,
        active_shards_percent: health.active_shards_percent_as_number,
        pending_tasks: health.number_of_pending_tasks,
        task_max_waiting_ms: health.task_max_waiting_in_queue_millis,
      };
      if (health.unassigned_shards > 0) {
        const shards = await es<any[]>(
          'GET',
          `/_cat/shards/${scope}?format=json&h=index,shard,prirep,state,unassigned.reason,unassigned.for&expand_wildcards=all`,
        );
        const unassigned = shards.filter((s) => s.state === 'UNASSIGNED');
        result.unassigned = unassigned.slice(0, 50).map((s) => ({
          index: s.index,
          shard: s.shard,
          type: s.prirep === 'p' ? 'primary' : 'replica',
          reason: s['unassigned.reason'],
          for: s['unassigned.for'],
        }));
        if (unassigned.length > 50) result.unassigned_note = `${unassigned.length - 50} more not shown`;
      }
      return result;
    },
  });

  const nodes = defineTool({
    name: 'elastic_nodes',
    title: 'Elasticsearch nodes',
    description: 'Per-node roles, master, heap/RAM/CPU/disk usage, load and uptime. Use to spot a hot, full or struggling node.',
    input: z.object({}),
    handler: async () => {
      const rows = await es<any[]>(
        'GET',
        '/_cat/nodes?format=json&h=name,ip,node.role,master,heap.percent,ram.percent,cpu,load_1m,load_5m,disk.used_percent,disk.avail,uptime&s=name',
      );
      return {
        count: rows.length,
        nodes: rows.map((n) => ({
          name: n.name,
          ip: n.ip,
          roles: n['node.role'],
          elected_master: n.master === '*',
          heap_pct: num(n['heap.percent']),
          ram_pct: num(n['ram.percent']),
          cpu_pct: num(n.cpu),
          load_1m: num(n.load_1m),
          load_5m: num(n.load_5m),
          disk_used_pct: num(n['disk.used_percent']),
          disk_available: n['disk.avail'],
          uptime: n.uptime,
        })),
      };
    },
  });

  const indices = defineTool({
    name: 'elastic_indices',
    title: 'Elasticsearch indices',
    description: 'Lists indices matching a pattern with health, doc count and size, largest first.',
    input: z.object({
      pattern: z.string().max(500).optional().describe('Index pattern, e.g. "logs-*". Defaults to the allowlist.'),
      limit: z.number().int().min(1).max(500).default(50),
    }),
    handler: async (args) => {
      const target = args.pattern ? checkIndex(args.pattern, allowlist, allowAll) : scope;
      const rows = await es<any[]>(
        'GET',
        `/_cat/indices/${target}?format=json&bytes=b&s=store.size:desc&h=index,health,status,docs.count,store.size,pri,rep,creation.date.string`,
      );
      return {
        total_matching: rows.length,
        indices: rows.slice(0, args.limit).map((i) => ({
          index: i.index,
          health: i.health,
          status: i.status,
          docs: num(i['docs.count']),
          size: humanBytes(num(i['store.size'])),
          primaries: num(i.pri),
          replicas: num(i.rep),
          created: i['creation.date.string'],
        })),
      };
    },
  });

  const search = defineTool({
    name: 'elastic_search',
    title: 'Search log documents',
    description:
      'Returns matching documents (newest first) from an index pattern within a time window. Use elastic_aggregate first to see volumes, then pull a small sample here. Ask for specific fields to keep output small.',
    input: z.object({
      index: z.string().max(500).describe('Index or pattern, e.g. "logs-*"'),
      query: querySchema,
      minutes: minutesSchema,
      time_field: timeFieldSchema,
      fields: z
        .array(z.string().regex(/^[A-Za-z0-9_.@*-]+$/))
        .max(50)
        .optional()
        .describe('Only return these fields, e.g. ["@timestamp","host.name","message"]'),
      size: z.number().int().min(1).max(100).default(20),
      order: z.enum(['desc', 'asc']).default('desc'),
    }),
    handler: async (args) => {
      const target = checkIndex(args.index, allowlist, allowAll);
      const res = await es('POST', `/${target}/_search?ignore_unavailable=true&allow_no_indices=true`, {
        size: args.size,
        timeout: '30s',
        track_total_hits: 10_000,
        sort: [{ [args.time_field]: { order: args.order, unmapped_type: 'date' } }],
        query: buildQuery(args.query, args.time_field, args.minutes),
        _source: args.fields ?? true,
      });
      const total = res.hits?.total;
      return {
        total_hits: typeof total === 'object' ? `${total.value}${total.relation === 'gte' ? '+' : ''}` : total,
        returned: res.hits?.hits?.length ?? 0,
        timed_out: res.timed_out || undefined,
        hits: (res.hits?.hits ?? []).map((h: any) => ({
          _index: h._index,
          _id: h._id,
          ...(clipStrings(h._source ?? {}, maxFieldChars) as Record<string, unknown>),
        })),
      };
    },
  });

  const aggregate = defineTool({
    name: 'elastic_aggregate',
    title: 'Count and group log documents',
    description:
      'Counts matching documents in a time window, shows volume over time, and optionally the top values of a field (e.g. host.name, log.level, event.dataset). Cheap; use this before elastic_search.',
    input: z.object({
      index: z.string().max(500).describe('Index or pattern, e.g. "logs-*"'),
      query: querySchema,
      minutes: minutesSchema,
      time_field: timeFieldSchema,
      group_by: z
        .string()
        .regex(/^[A-Za-z0-9_.@-]+$/)
        .optional()
        .describe('Keyword field to group by, e.g. "host.name" (use the .keyword sub-field for text fields)'),
      top: z.number().int().min(1).max(50).default(10),
      histogram: z.boolean().default(true).describe('Include counts over time'),
    }),
    handler: async (args) => {
      const target = checkIndex(args.index, allowlist, allowAll);
      const interval = histogramInterval(args.minutes);
      const aggs: Record<string, unknown> = {};
      if (args.group_by) aggs.top_values = { terms: { field: args.group_by, size: args.top } };
      if (args.histogram) {
        aggs.over_time = { date_histogram: { field: args.time_field, fixed_interval: interval, min_doc_count: 0, extended_bounds: { min: `now-${args.minutes}m`, max: 'now' } } };
      }
      const res = await es('POST', `/${target}/_search?ignore_unavailable=true&allow_no_indices=true`, {
        size: 0,
        timeout: '30s',
        track_total_hits: true,
        query: buildQuery(args.query, args.time_field, args.minutes),
        aggs,
      });
      return {
        window_minutes: args.minutes,
        total: res.hits?.total?.value ?? res.hits?.total,
        timed_out: res.timed_out || undefined,
        top_values: res.aggregations?.top_values
          ? {
              field: args.group_by,
              buckets: res.aggregations.top_values.buckets.map((b: any) => ({ value: b.key_as_string ?? b.key, count: b.doc_count })),
              other_count: res.aggregations.top_values.sum_other_doc_count || undefined,
            }
          : undefined,
        over_time: res.aggregations?.over_time
          ? {
              interval,
              buckets: res.aggregations.over_time.buckets.map((b: any) => ({ time: b.key_as_string, count: b.doc_count })),
            }
          : undefined,
      };
    },
  });

  return {
    name: 'elastic',
    tools: [clusterHealth, nodes, indices, search, aggregate],
    check: async () => {
      const info = await es('GET', '/');
      const health = await es('GET', '/_cluster/health');
      return { cluster: info.cluster_name, version: info.version?.number, status: health.status, index_allowlist: allowPatterns };
    },
  };
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function humanBytes(bytes: number | null): string | null {
  if (bytes === null) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}
