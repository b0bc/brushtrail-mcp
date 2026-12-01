import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { ConfigError } from './config.js';
import { log } from './log.js';

/**
 * Static bearer-token auth.
 *
 * MCP_TOKENS holds one or more `name=token` pairs, comma separated:
 *
 *   MCP_TOKENS=claude-desktop=6f1c...,holmes=a93e...
 *
 * The name is what shows up as `client` in the audit log, so give each
 * client its own token. Generate tokens with `openssl rand -hex 32`.
 */

interface TokenEntry {
  name: string;
  digest: Buffer;
}

const MIN_TOKEN_LENGTH = 24;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function loadTokens(raw: string | undefined): TokenEntry[] {
  if (!raw || !raw.trim()) {
    throw new ConfigError(
      'MCP_TOKENS is not set. Add at least one client token, e.g. MCP_TOKENS=claude-desktop=$(openssl rand -hex 32)',
    );
  }
  const entries: TokenEntry[] = [];
  const names = new Set<string>();
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq <= 0 || eq === part.length - 1) {
      throw new ConfigError(`MCP_TOKENS entry must look like name=token (problem near "${part.slice(0, eq > 0 ? eq : 12)}...")`);
    }
    const name = part.slice(0, eq).trim();
    const token = part.slice(eq + 1).trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
      throw new ConfigError(`MCP_TOKENS client name "${name}" may only contain letters, digits, dot, dash and underscore`);
    }
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new ConfigError(`MCP_TOKENS token for "${name}" is too short; use at least ${MIN_TOKEN_LENGTH} characters`);
    }
    if (names.has(name)) {
      throw new ConfigError(`MCP_TOKENS has two entries named "${name}"`);
    }
    names.add(name);
    entries.push({ name, digest: digest(token) });
  }
  return entries;
}

/** Express middleware: rejects requests without a valid bearer token and attaches AuthInfo as req.auth. */
export function requireToken(entries: TokenEntry[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      deny(res, req, 'missing bearer token');
      return;
    }
    const presented = digest(match[1].trim());
    // Compare against every entry so timing doesn't reveal which one matched.
    let found: TokenEntry | undefined;
    for (const entry of entries) {
      if (timingSafeEqual(presented, entry.digest)) found = entry;
    }
    if (!found) {
      deny(res, req, 'invalid bearer token');
      return;
    }
    const auth: AuthInfo = { token: '[redacted]', clientId: found.name, scopes: ['read'] };
    (req as Request & { auth?: AuthInfo }).auth = auth;
    next();
  };
}

function deny(res: Response, req: Request, reason: string): void {
  log.warn('auth_denied', { reason, ip: req.ip, path: req.path });
  res
    .status(401)
    .set('WWW-Authenticate', 'Bearer realm="homelab-mcp"')
    .json({ error: 'unauthorized' });
}
