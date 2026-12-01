import { z } from 'zod';
import type { Pack, ToolDef } from './packs/types.js';

/**
 * Renders the human-readable /docs page. Everything is generated from the
 * live tool definitions, so the page can't drift from what the server serves.
 * It deliberately contains no secrets and no backend URLs.
 */

interface ParamDoc {
  name: string;
  type: string;
  required: boolean;
  defaultValue?: string;
  description?: string;
}

interface JsonSchemaProp {
  type?: string | string[];
  enum?: unknown[];
  items?: JsonSchemaProp;
  default?: unknown;
  description?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  maxItems?: number;
  pattern?: string;
}

export function describeParams(schema: z.ZodObject<z.ZodRawShape>): ParamDoc[] {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
    properties?: Record<string, JsonSchemaProp>;
    required?: string[];
  };
  const required = new Set(json.required ?? []);
  return Object.entries(json.properties ?? {}).map(([name, p]) => ({
    name,
    type: typeLabel(p),
    required: required.has(name) && p.default === undefined,
    defaultValue: p.default !== undefined ? JSON.stringify(p.default) : undefined,
    description: p.description,
  }));
}

function typeLabel(p: JsonSchemaProp): string {
  if (p.enum) return p.enum.map((v) => JSON.stringify(v)).join(' | ');
  let t = Array.isArray(p.type) ? p.type.join(' | ') : p.type ?? 'any';
  if (t === 'array' && p.items) t = `${typeLabel(p.items)}[]`;
  const range: string[] = [];
  if (p.minimum !== undefined && p.maximum !== undefined) range.push(`${p.minimum}–${p.maximum}`);
  else if (p.minimum !== undefined) range.push(`≥ ${p.minimum}`);
  else if (p.maximum !== undefined) range.push(`≤ ${p.maximum}`);
  if (p.maxItems !== undefined) range.push(`max ${p.maxItems} items`);
  return range.length ? `${t} (${range.join(', ')})` : t;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface DocsInput {
  version: string;
  packs: Pack[];
  tools: ToolDef[];
  /** e.g. https://mcp.lan.brushtrail.red — derived from the request. */
  baseUrl: string;
  /** Result of each pack's check(): ok + a short, non-secret summary. */
  status: Record<string, { ok: boolean; summary: string }>;
  clients: string[];
}

export function renderDocs(d: DocsInput): string {
  const mcpUrl = `${d.baseUrl}/mcp`;
  const toolsByPack = new Map<string, ToolDef[]>();
  for (const pack of d.packs) toolsByPack.set(pack.name, pack.tools);
  const packTools = new Set(d.packs.flatMap((p) => p.tools.map((t) => t.name)));
  const coreTools = d.tools.filter((t) => !packTools.has(t.name));
  if (coreTools.length) toolsByPack.set('core', coreTools);

  const toc = [...toolsByPack.entries()]
    .map(([pack, tools]) => `<li><b>${esc(pack)}</b>: ${tools.map((t) => `<a href="#${t.name}"><code>${t.name}</code></a>`).join(', ')}</li>`)
    .join('');

  const statusRows = Object.entries(d.status)
    .map(([pack, s]) => `<tr><td><code>${esc(pack)}</code></td><td><span class="pill ${s.ok ? 'ok' : 'bad'}">${s.ok ? 'reachable' : 'error'}</span></td><td>${esc(s.summary)}</td></tr>`)
    .join('');

  const toolSections = [...toolsByPack.entries()]
    .map(([pack, tools]) => {
      const cards = tools
        .map((t) => {
          const params = describeParams(t.input);
          const table = params.length
            ? `<table class="params"><thead><tr><th>Parameter</th><th>Type</th><th>Default</th><th>Description</th></tr></thead><tbody>${params
                .map(
                  (p) =>
                    `<tr><td><code>${esc(p.name)}</code>${p.required ? ' <span class="req">required</span>' : ''}</td><td><code>${esc(p.type)}</code></td><td>${p.defaultValue ? `<code>${esc(p.defaultValue)}</code>` : '—'}</td><td>${esc(p.description ?? '')}</td></tr>`,
                )
                .join('')}</tbody></table>`
            : '<p class="muted">No parameters.</p>';
          const example = JSON.stringify(
            Object.fromEntries(params.filter((p) => p.required).map((p) => [p.name, exampleValue(p)])),
          );
          return `<article class="tool" id="${t.name}"><h3><code>${t.name}</code> <span class="muted">${esc(t.title)}</span></h3><p>${esc(t.description)}</p>${table}<details><summary>Example call (JSON-RPC)</summary><pre>${esc(
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: t.name, arguments: JSON.parse(example) } }, null, 2),
          )}</pre></details></article>`;
        })
        .join('');
      return `<section><h2 id="pack-${pack}">${esc(pack)} <span class="muted">(${tools.length} tools)</span></h2>${cards}</section>`;
    })
    .join('');

  const desktopConfig = JSON.stringify(
    {
      mcpServers: {
        homelab: {
          command: 'npx',
          args: ['-y', 'mcp-remote', mcpUrl, '--header', 'Authorization:${AUTH_HEADER}'],
          env: { AUTH_HEADER: 'Bearer <your token>' },
        },
      },
    },
    null,
    2,
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>brushtrail-mcp docs</title>
<style>
:root { --bg:#f7f7f5; --fg:#1d1d1b; --muted:#6b6b66; --card:#fff; --line:#e3e2dc; --accent:#0f6e56; --code:#f0efe9; --ok:#1d7a3a; --bad:#a32d2d; }
@media (prefers-color-scheme: dark) { :root { --bg:#141413; --fg:#ecebe6; --muted:#9c9a92; --card:#1e1e1c; --line:#33332f; --accent:#5dcaa5; --code:#2a2a27; --ok:#6fcf8a; --bad:#f09595; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 system-ui, -apple-system, Segoe UI, sans-serif; }
main { max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; }
h1 { font-size: 26px; margin: 0 0 4px; } h2 { font-size: 20px; margin: 36px 0 12px; border-bottom:1px solid var(--line); padding-bottom:6px; } h3 { font-size: 16px; margin: 0 0 6px; }
a { color: var(--accent); } code, pre { font-family: ui-monospace, Consolas, monospace; font-size: 13px; }
code { background: var(--code); padding: 1px 5px; border-radius: 4px; }
pre { background: var(--code); padding: 12px; border-radius: 8px; overflow-x: auto; }
pre code { background: none; padding: 0; }
.muted { color: var(--muted); font-weight: normal; }
.tool { background: var(--card); border:1px solid var(--line); border-radius: 10px; padding: 16px 18px; margin: 12px 0; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 500; }
.req { color: var(--bad); font-size: 12px; }
.pill { font-size: 12px; padding: 2px 8px; border-radius: 10px; border: 1px solid currentColor; }
.pill.ok { color: var(--ok); } .pill.bad { color: var(--bad); }
.grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.box { background: var(--card); border:1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
details summary { cursor: pointer; color: var(--muted); margin-top: 8px; }
</style>
</head>
<body><main>
<h1>brushtrail-mcp</h1>
<p class="muted">Read-only MCP server for the home lab · v${esc(d.version)} · <a href="https://github.com/b0bc/brushtrail-mcp">source on GitHub</a></p>

<div class="grid">
  <div class="box"><b>MCP endpoint</b><br><code>${esc(mcpUrl)}</code><br><span class="muted">Streamable HTTP, stateless. Bearer token required.</span></div>
  <div class="box"><b>Tools</b><br>${d.tools.length} tools in ${d.packs.length} packs<br><span class="muted">All read-only. Nothing here can change a system.</span></div>
  <div class="box"><b>Health</b><br><a href="${esc(d.baseUrl)}/healthz"><code>/healthz</code></a><br><span class="muted">Liveness only; no auth.</span></div>
</div>

<h2>Backend status</h2>
<table><thead><tr><th>Pack</th><th>Status</th><th>Details</th></tr></thead><tbody>${statusRows}</tbody></table>
<p class="muted">Checked when this page loaded.</p>

<h2>Tools</h2>
<ul>${toc}</ul>
${toolSections}

<h2>Connecting</h2>
<h3>Claude Desktop</h3>
<p>Add to <code>claude_desktop_config.json</code> (Settings → Developer → Edit Config), then fully restart Claude Desktop. Needs Node.js for <code>npx</code>.</p>
<pre><code>${esc(desktopConfig)}</code></pre>
<h3>Claude Code</h3>
<pre><code>claude mcp add --transport http homelab ${esc(mcpUrl)} \\
  --header "Authorization: Bearer &lt;your token&gt;"</code></pre>
<h3>MCP Inspector</h3>
<pre><code>npx @modelcontextprotocol/inspector</code></pre>
<p>Transport <i>Streamable HTTP</i>, URL <code>${esc(mcpUrl)}</code>, header <code>Authorization: Bearer &lt;your token&gt;</code>.</p>

<h2>Auth, tokens and audit</h2>
<ul>
  <li>Each client has its own token, set in <code>MCP_TOKENS</code> as <code>name=token</code> in the server's <code>.env</code>. Configured clients: ${d.clients.map((c) => `<code>${esc(c)}</code>`).join(', ')}.</li>
  <li>To add a client, generate a token with <code>openssl rand -hex 32</code>, append <code>,name=token</code> to <code>MCP_TOKENS</code>, and run <code>docker compose up -d</code>.</li>
  <li>Every tool call is logged as a JSON line with <code>"audit": true</code>: client, tool, arguments, duration, result size. View with <code>docker compose logs</code>.</li>
  <li>Backend credentials are read-only (Zabbix role allows only <code>*.get</code>; Elastic API key has read/monitor on allow-listed indices).</li>
</ul>

<h2>Operations</h2>
<pre><code>cd /opt/brushtrail-mcp
git pull &amp;&amp; docker compose up -d --build   # update
docker compose logs -f                      # logs and audit trail
docker compose restart                      # after editing .env</code></pre>
</main></body></html>`;
}

function exampleValue(p: ParamDoc): unknown {
  if (p.name === 'host') return 'h2o-pi';
  if (p.name === 'index') return 'logs-*';
  if (p.name === 'itemid') return '12345';
  if (p.type.startsWith('number') || p.type.startsWith('integer')) return 1;
  if (p.type.startsWith('boolean')) return true;
  return 'value';
}
