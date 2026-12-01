import type { Server as HttpServer } from 'node:http';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { loadTokens, requireToken } from './auth.js';
import { renderDocs, type DocsInput } from './docs.js';
import { ConfigError, envInt, envList, envOpt, envStr } from './config.js';
import { audit, log } from './log.js';
import { loadPacks } from './packs/index.js';
import type { Pack, ToolDef } from './packs/types.js';

const VERSION = '0.1.0';

const INSTRUCTIONS = `Read-only access to home lab monitoring.
- Zabbix tools (zabbix_*): current problems, recent events, hosts, items and metric history. Start with zabbix_problems for "what's wrong right now".
- Elasticsearch tools (elastic_*): cluster health, nodes, indices, log search and aggregations. Prefer elastic_aggregate to get counts before pulling raw documents with elastic_search, and keep time windows tight.
- homelab_check verifies the server can reach each backend.
No tool here can change anything.`;

interface Settings {
  port: number;
  host: string;
  allowedHosts?: string[];
  maxOutputChars: number;
}

function readSettings(): Settings {
  const allowed = envList('ALLOWED_HOSTS');
  // Keep loopback allowed so the container's own healthcheck still works.
  if (allowed.length) allowed.push('localhost', '127.0.0.1');
  return {
    port: envInt('PORT', 3000, 1, 65535),
    host: envStr('BIND_HOST', '0.0.0.0'),
    allowedHosts: allowed.length ? [...new Set(allowed)] : undefined,
    maxOutputChars: envInt('MAX_OUTPUT_CHARS', 60_000, 1_000, 1_000_000),
  };
}

/** Runs one tool: calls the handler, shapes the MCP result, writes the audit record. */
async function runTool(tool: ToolDef, args: unknown, client: string, maxOutputChars: number) {
  const started = Date.now();
  try {
    const result = await tool.handler(args);
    let text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    const truncated = text.length > maxOutputChars;
    if (truncated) {
      text = `${text.slice(0, maxOutputChars)}\n… [output truncated at ${maxOutputChars} characters; narrow the query (smaller limit, shorter time range, fewer fields)]`;
    }
    audit({ client, tool: tool.name, args, ok: true, durationMs: Date.now() - started, outputChars: text.length, truncated });
    return { content: [{ type: 'text' as const, text }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    audit({ client, tool: tool.name, args, ok: false, durationMs: Date.now() - started, error: message });
    return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
  }
}

function buildCheckTool(packs: Pack[]): ToolDef {
  return {
    name: 'homelab_check',
    title: 'Check backend connectivity',
    description:
      'Checks that this server can reach and authenticate to each configured backend (Zabbix, Elasticsearch). Use it when other tools fail.',
    input: z.object({}),
    handler: async () => {
      const results: Record<string, unknown> = { server: { version: VERSION, packs: packs.map((p) => p.name) } };
      for (const pack of packs) {
        try {
          results[pack.name] = { ok: true, ...(await pack.check()) };
        } catch (err) {
          results[pack.name] = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      return results;
    },
  };
}

/**
 * Factory called by createMcpHandler for EVERY request. Building a fresh
 * McpServer per request is what keeps concurrent clients isolated (see
 * CVE-2026-25536 for what happens when instances are shared).
 */
function makeServerFactory(tools: ToolDef[], maxOutputChars: number) {
  return (ctx: McpRequestContext) => {
    const client = ctx.authInfo?.clientId ?? 'unknown';
    const server = new McpServer({ name: 'homelab-mcp', version: VERSION }, { instructions: INSTRUCTIONS });
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.input,
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (args: unknown) => runTool(tool, args, client, maxOutputChars),
      );
    }
    return server;
  };
}

async function main(): Promise<void> {
  const settings = readSettings();
  const tokens = loadTokens(envOpt('MCP_TOKENS'));
  const packs = loadPacks(envList('PACKS', ['zabbix', 'elastic']));
  const tools = [...packs.flatMap((p) => p.tools), buildCheckTool(packs)];

  const mcpHandler = createMcpHandler(makeServerFactory(tools, settings.maxOutputChars), {
    legacy: 'stateless', // also serve 2025-era clients (mcp-remote, older Claude Desktop builds)
    onerror: (err) => log.error('mcp_handler_error', { error: err.message }),
  });
  const nodeHandler = toNodeHandler(mcpHandler, {
    onerror: (err) => log.error('mcp_adapter_error', { error: err.message }),
  });

  const app = createMcpExpressApp({ host: settings.host, allowedHosts: settings.allowedHosts });
  app.disable('x-powered-by');
  // Behind haproxy/nginx, set TRUST_PROXY=1 (hop count) or a proxy IP so audit logs show real client IPs.
  const trustProxy = envOpt('TRUST_PROXY');
  app.set('trust proxy', trustProxy === undefined ? false : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);

  // Unauthenticated liveness probe for Docker / haproxy. Reveals nothing about backends.
  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ status: 'ok', version: VERSION });
  });

  // Human-readable docs, generated from the live tool definitions. No auth, no secrets.
  let statusCache: { at: number; value: DocsInput['status'] } | undefined;
  const backendStatus = async (): Promise<DocsInput['status']> => {
    if (statusCache && Date.now() - statusCache.at < 30_000) return statusCache.value;
    const value: DocsInput['status'] = {};
    await Promise.all(
      packs.map(async (pack) => {
        try {
          const info = await pack.check();
          value[pack.name] = {
            ok: true,
            summary: Object.entries(info)
              .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
              .join(' · '),
          };
        } catch (err) {
          value[pack.name] = { ok: false, summary: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    statusCache = { at: Date.now(), value };
    return value;
  };
  app.get(['/docs', '/docs/'], async (req: Request, res: Response) => {
    const html = renderDocs({
      version: VERSION,
      packs,
      tools,
      baseUrl: `${req.protocol}://${req.get('host')}`,
      status: await backendStatus(),
      clients: tokens.map((t) => t.name),
    });
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:");
    res.type('html').send(html);
  });
  app.get('/', (_req: Request, res: Response) => res.redirect(302, '/docs'));

  app.all('/mcp', requireToken(tokens), (req: Request, res: Response) => {
    void nodeHandler(req, res, req.body);
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not found' });
  });

  const httpServer: HttpServer = app.listen(settings.port, settings.host, () => {
    log.info('listening', {
      url: `http://${settings.host}:${settings.port}/mcp`,
      version: VERSION,
      packs: packs.map((p) => p.name),
      tools: tools.map((t) => t.name),
      clients: tokens.map((t) => t.name),
      hostValidation: settings.allowedHosts ?? 'off',
    });
  });

  // Report backend connectivity at startup without blocking or failing the server.
  for (const pack of packs) {
    pack
      .check()
      .then((info) => log.info('backend_ok', { pack: pack.name, ...info }))
      .catch((err: Error) => log.warn('backend_unreachable', { pack: pack.name, error: err.message }));
  }

  const shutdown = (signal: string) => {
    log.info('shutting_down', { signal });
    httpServer.close();
    void mcpHandler.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    log.error('config_error', { error: err.message });
  } else {
    log.error('startup_failed', { error: err instanceof Error ? err.stack ?? err.message : String(err) });
  }
  process.exit(1);
});
