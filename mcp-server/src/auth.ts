// Bearer-token check for /api/mcp.
//
// Tokens live only in environment variables:
//   MCP_ACCESS_TOKEN        the token the bots use
//   MCP_ACCESS_TOKEN_NEXT   a second valid token, for rotating without downtime
//   MCP_EXTRA_TOKENS        optional "label:token,label:token", one token per bot
//   MCP_TEST_TOKEN          sees ONLY test accounts (emails ending .test / @example.com)
//
// A token is never logged and never stored. The audit log gets a token id:
// the label plus the first 8 hex characters of the token's SHA-256.

import { createHash, timingSafeEqual } from 'node:crypto';

export interface Caller {
  tokenId: string;
  testOnly: boolean;
}

interface KnownToken {
  label: string;
  hash: Buffer;
  testOnly: boolean;
}

/** Anything shorter is treated as "not configured", so a weak token can never be accepted. */
export const MIN_TOKEN_LENGTH = 32;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function knownTokens(env: NodeJS.ProcessEnv): KnownToken[] {
  const out: KnownToken[] = [];
  const add = (label: string, raw: string | undefined, testOnly: boolean) => {
    const token = (raw ?? '').trim();
    if (token.length >= MIN_TOKEN_LENGTH) out.push({ label, hash: sha256(token), testOnly });
  };
  add('primary', env.MCP_ACCESS_TOKEN, false);
  add('next', env.MCP_ACCESS_TOKEN_NEXT, false);
  add('test', env.MCP_TEST_TOKEN, true);
  for (const pair of (env.MCP_EXTRA_TOKENS ?? '').split(',')) {
    const i = pair.indexOf(':');
    if (i < 1) continue;
    const label = pair.slice(0, i).trim().toLowerCase();
    if (!/^[a-z0-9_-]{1,24}$/.test(label) || ['primary', 'next', 'test'].includes(label)) continue;
    add(label, pair.slice(i + 1), false);
  }
  return out;
}

/** Returns who is calling, or null for anything that is not a valid "Bearer <token>". */
export function authenticate(header: unknown, env: NodeJS.ProcessEnv = process.env): Caller | null {
  if (typeof header !== 'string') return null;
  const m = /^Bearer ([\x21-\x7e]{1,512})$/.exec(header);
  if (!m) return null;
  const presented = sha256(m[1]);
  let match: KnownToken | null = null;
  // Compare against every configured token, in constant time, without stopping early.
  for (const t of knownTokens(env)) {
    if (timingSafeEqual(presented, t.hash) && !match) match = t;
  }
  if (!match) return null;
  return { tokenId: `${match.label}:${match.hash.toString('hex').slice(0, 8)}`, testOnly: match.testOnly };
}
