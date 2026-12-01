/**
 * Tiny fetch wrapper shared by the packs: timeouts, JSON parsing and error
 * messages that are useful to the model without ever echoing credentials.
 */

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  /** Label used in error messages, e.g. "Elasticsearch". */
  service: string;
}

export async function requestJson<T = unknown>(url: string, opts: RequestOptions): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    throw new UpstreamError(`${opts.service} is unreachable: ${describeNetworkError(err)}`);
  }

  const text = await response.text();
  if (!response.ok) {
    throw new UpstreamError(
      `${opts.service} returned HTTP ${response.status}: ${summarizeErrorBody(text)}`,
      response.status,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(`${opts.service} returned a non-JSON response: ${text.slice(0, 200)}`);
  }
}

function describeNetworkError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'request timed out';
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ''}`;
    return err.message;
  }
  return String(err);
}

function summarizeErrorBody(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { reason?: string; type?: string; root_cause?: { reason?: string }[] } | string };
    if (typeof parsed.error === 'string') return parsed.error.slice(0, 500);
    const reason = parsed.error?.root_cause?.[0]?.reason ?? parsed.error?.reason;
    if (reason) return `${parsed.error?.type ?? 'error'}: ${reason}`.slice(0, 500);
  } catch {
    /* not JSON */
  }
  return text.slice(0, 500) || '(empty body)';
}

/** "3h 12m" style durations for model-friendly output. */
export function humanDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function unixToIso(seconds: string | number): string {
  return new Date(Number(seconds) * 1000).toISOString();
}

/** Recursively shorten long strings so one huge log message can't blow up the context. */
export function clipStrings(value: unknown, maxLen: number): unknown {
  if (typeof value === 'string') {
    return value.length > maxLen ? `${value.slice(0, maxLen)}… [${value.length - maxLen} more chars]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, maxLen));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, maxLen)]));
  }
  return value;
}
