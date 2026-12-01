import type { z } from 'zod';

/**
 * A tool definition. Handlers return plain JSON-able data; the server core
 * turns that into an MCP result, truncates oversized output, catches errors
 * and writes the audit log entry. Every tool in this server is read-only.
 */
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  handler: (args: any) => Promise<unknown>;
}

/** Typed helper so each handler gets its args inferred from its zod schema. */
export function defineTool<S extends z.ZodObject<z.ZodRawShape>>(def: {
  name: string;
  title: string;
  description: string;
  input: S;
  handler: (args: z.infer<S>) => Promise<unknown>;
}): ToolDef {
  return def as ToolDef;
}

/**
 * A pack groups the tools for one backend. Packs are built once at startup
 * (they only hold config and an HTTP client, no per-request state); the
 * server registers their tools on a fresh McpServer for every request.
 */
export interface Pack {
  name: string;
  tools: ToolDef[];
  /** Connectivity/auth check, used at startup and by the homelab_check tool. */
  check: () => Promise<Record<string, unknown>>;
}

export type PackFactory = () => Pack;
