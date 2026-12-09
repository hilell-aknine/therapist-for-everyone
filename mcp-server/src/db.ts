// The only door from the MCP server into the database: calling one of the mcp_*
// Postgres functions by name. There is no way to send SQL from here.
//
// The Supabase service key is read from the environment on the server, sent only to
// Supabase, and never appears in a result, an error or a log line.

export class DbError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

export interface Db {
  rpc(fn: string, args: Record<string, unknown>): Promise<unknown>;
}

const ALLOWED_FUNCTIONS = new Set([
  'mcp_call_begin',
  'mcp_call_end',
  'mcp_find_student',
  'mcp_lesson_progress_summary',
  'mcp_list_new_signups',
  'mcp_list_inactive_students',
  'mcp_list_email_optouts',
  'mcp_list_master_buyers',
  'mcp_product_access',
  'mcp_backup_status',
  'mcp_add_email_optout',
  'mcp_add_master_interest',
]);

export function supabaseDb(env: NodeJS.ProcessEnv = process.env): Db | null {
  const url = (env.SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_KEY ?? '').trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || key.length < 20) return null;

  return {
    async rpc(fn, args) {
      if (!ALLOWED_FUNCTIONS.has(fn)) throw new DbError('function_not_allowed');
      let res: Response;
      try {
        res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
          method: 'POST',
          headers: {
            apikey: key,
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            // This project's REST default schema is not `public`.
            'Content-Profile': 'public',
            'Accept-Profile': 'public',
          },
          body: JSON.stringify(args),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new DbError('db_unreachable');
      }
      const text = await res.text();
      if (!res.ok) {
        // Our functions raise short snake_case codes (bad_email, reason_required…).
        // Anything else stays inside: the caller only ever sees "db_error".
        let code = 'db_error';
        try {
          const message = String((JSON.parse(text) as { message?: unknown }).message ?? '');
          if (/^[a-z][a-z0-9_]{2,60}$/.test(message)) code = message;
        } catch {
          /* keep db_error */
        }
        throw new DbError(code);
      }
      if (text === '') return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new DbError('db_error');
      }
    },
  };
}
