// /api/mcp — the portal's remote MCP server (Streamable HTTP, stateless).
//
// Order of checks, on every request:
//   1. "Authorization: Bearer <token>" must match a configured token → otherwise 401.
//   2. Only POST carries MCP messages → otherwise 405.
//   3. The message is handed to the official MCP SDK, which exposes the fixed tool list.
//
// Nothing here logs a header, a token, a key or a request body.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authenticate } from './auth.js';
import { supabaseDb, type Db } from './db.js';
import { buildServer } from './tools.js';

const MAX_BODY_BYTES = 100_000;

type Req = IncomingMessage & { body?: unknown };

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

async function readJson(req: Req): Promise<unknown> {
  // On Vercel the body is already parsed (and the getter throws on bad JSON).
  const parsed = req.body;
  if (parsed !== undefined) {
    if (Buffer.isBuffer(parsed)) return JSON.parse(parsed.toString('utf8'));
    return typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('too_large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createHandler(options: { env?: NodeJS.ProcessEnv; db?: Db } = {}) {
  return async function handler(req: Req, res: ServerResponse): Promise<void> {
    const env = options.env ?? process.env;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');

    const caller = authenticate(req.headers.authorization, env);
    if (!caller) {
      reply(res, 401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    if (req.method !== 'POST') {
      reply(res, 405, 'Method not allowed. Send MCP messages with POST.', { Allow: 'POST' });
      return;
    }
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      reply(res, 413, 'Request too large');
      return;
    }

    const db = options.db ?? supabaseDb(env);
    if (!db) {
      console.error('mcp: database environment variables are missing');
      reply(res, 503, 'Server is not configured');
      return;
    }

    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      reply(res, 400, 'Body must be JSON');
      return;
    }

    try {
      const server = buildServer(caller, db);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      console.error('mcp: request failed');
      if (!res.headersSent) reply(res, 500, 'Internal error');
    }
  };
}

export default createHandler();
