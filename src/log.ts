/**
 * Minimal structured logger: one JSON object per line on stdout.
 * Docker captures stdout, and JSON lines are easy to ship to Elasticsearch
 * (Filebeat / Elastic Agent) or grep by hand.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const configured = (process.env.LOG_LEVEL?.toLowerCase() as Level) || 'info';
const threshold = ORDER[configured] ?? ORDER.info;

function write(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (ORDER[level] < threshold) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  if (level === 'error' || level === 'warn') {
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => write('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => write('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => write('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => write('error', msg, fields),
};

/**
 * Audit record for every tool call. Kept separate from normal logs with
 * `"audit": true` so it can be filtered or routed on its own.
 */
export function audit(fields: {
  client: string;
  tool: string;
  args: unknown;
  ok: boolean;
  durationMs: number;
  outputChars?: number;
  truncated?: boolean;
  error?: string;
}): void {
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'tool_call', audit: true, ...fields }) + '\n',
  );
}
