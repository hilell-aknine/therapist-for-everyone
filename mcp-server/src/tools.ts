// The complete list of things the MCP server can do. Eight read tools, two write
// tools, nothing else: no SQL, no table access, no way to add a tool at runtime.
//
// Every call goes through run(): audit row + rate limit first, then the tool, then
// the result (row count or error) is written back to the same audit row.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Caller } from './auth.js';
import { DbError, type Db } from './db.js';

export const SERVER_NAME = 'beit-hametaplim-portal';
export const SERVER_VERSION = '1.0.0';
export const RATE_LIMIT_PER_MINUTE = 60;

export const TOOL_NAMES = [
  'find_student',
  'lesson_progress_summary',
  'list_new_signups',
  'list_inactive_students',
  'list_email_optouts',
  'list_master_buyers',
  'lookup_product_access',
  'backup_status',
  'add_email_optout',
  'add_master_interest',
] as const;

const MESSAGES: Record<string, string> = {
  need_email_phone_or_name: 'Give at least one of: email, phone, name (name needs 2+ characters, phone 7+ digits).',
  bad_group_by: "group_by must be 'lessons', 'last_login' or 'both'.",
  bad_email: 'That is not a valid email address.',
  bad_since: 'since must be a date such as 2026-12-01 or 2026-12-01T08:00:00Z.',
  reason_required: 'A reason is required.',
  note_required: 'A note is required.',
  test_token_test_addresses_only: 'The test token can only write test addresses (ending in .test or @example.com).',
  db_unreachable: 'The database did not answer. Try again in a minute.',
};

// Belt and braces: the database functions already return a fixed column list, and
// this drops any field that even looks like a credential or a payment detail.
const FORBIDDEN_KEY = /pass(word)?|secret|token|api_?key|card|cvv|price|amount|payment|signature|id_number|contract/i;

export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!FORBIDDEN_KEY.test(k)) out[k] = scrub(v);
    }
    return out;
  }
  return value;
}

function countRows(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (data && typeof data === 'object') {
    const rows = (data as { rows?: unknown }).rows;
    if (Array.isArray(rows)) return rows.length;
    const lists = Object.values(data as Record<string, unknown>).filter(Array.isArray) as unknown[][];
    if (lists.length) return lists.reduce((n, l) => n + l.length, 0);
    return 1;
  }
  return data == null ? 0 : 1;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export function buildServer(caller: Caller, db: Db): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Data of the Beit HaMetaplim learning portal (therapist-home.com). Read tools return student ' +
        'contact details: use them only for the task you were given. lessons_completed counts the free ' +
        'practitioner course. last_login is the last time the student was seen in the portal. ' +
        'Payment details, passwords and login tokens are never available here. ' +
        `Limit: ${RATE_LIMIT_PER_MINUTE} calls per minute.`,
    },
  );

  async function run(tool: string, args: Record<string, unknown>, work: () => Promise<unknown>): Promise<ToolResult> {
    let auditId: number;
    try {
      const begin = (await db.rpc('mcp_call_begin', {
        p_token_id: caller.tokenId,
        p_tool: tool,
        p_args: args,
        p_limit: RATE_LIMIT_PER_MINUTE,
      })) as { allowed?: boolean; audit_id?: number; retry_after?: number } | null;
      if (!begin?.allowed) {
        if (begin && begin.allowed === false) {
          return fail(`Rate limit reached (${RATE_LIMIT_PER_MINUTE} calls per minute). Try again in ${begin.retry_after ?? 60} seconds.`);
        }
        throw new DbError('db_error');
      }
      auditId = Number(begin.audit_id);
    } catch {
      // No audit row, no data: a call that cannot be recorded is refused.
      return fail('The call could not be recorded in the audit log, so it was not run. Try again in a minute.');
    }

    try {
      const data = scrub(await work());
      const rows = countRows(data);
      await db.rpc('mcp_call_end', { p_audit_id: auditId, p_row_count: rows, p_ok: true, p_error: null }).catch(() => {});
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch (e) {
      const code = e instanceof DbError ? e.code : 'internal_error';
      await db.rpc('mcp_call_end', { p_audit_id: auditId, p_row_count: 0, p_ok: false, p_error: code }).catch(() => {});
      return fail(MESSAGES[code] ?? 'The request failed. Nothing was changed.');
    }
  }

  const t = caller.testOnly;
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const limit = z.number().int().min(1).max(500).optional().describe('Most rows to return. Default 200, at most 500.');

  // ── read ──────────────────────────────────────────────────────────────────
  server.registerTool(
    'find_student',
    {
      title: 'Find a student',
      description:
        'Look up a student by email (exact), phone (any format) or name (part of it). Give at least one. ' +
        'Returns up to 10 matches: name, email, phone, signup date, last login, lessons completed, ' +
        'email opt-out status, and whether they bought the Master.',
      inputSchema: {
        email: z.string().max(254).optional(),
        phone: z.string().max(30).optional(),
        name: z.string().max(80).optional(),
      },
      annotations: read,
    },
    (a) =>
      run('find_student', a, () =>
        db.rpc('mcp_find_student', { p_email: a.email ?? null, p_phone: a.phone ?? null, p_name: a.name ?? null, p_test_only: t }),
      ),
  );

  server.registerTool(
    'lesson_progress_summary',
    {
      title: 'Lesson progress summary',
      description:
        'Counts of students, with no names. group_by "lessons": how many students completed 0, 1, 2… lessons. ' +
        '"last_login": how many were last seen 0-14 days ago, 15-45 days ago, 45+ days ago. "both": both lists and the cross of the two.',
      inputSchema: { group_by: z.enum(['lessons', 'last_login', 'both']).optional().describe('Default: both.') },
      annotations: read,
    },
    (a) =>
      run('lesson_progress_summary', a, () =>
        db.rpc('mcp_lesson_progress_summary', { p_group_by: a.group_by ?? 'both', p_test_only: t }),
      ),
  );

  server.registerTool(
    'list_new_signups',
    {
      title: 'New signups',
      description:
        'Students who signed up on or after a date, newest first: name, email, phone, signup date, last login, ' +
        'lessons completed, signup source. "total" is the full count even when the list is cut by limit.',
      inputSchema: {
        since: z.string().max(40).describe('Date or date-time, e.g. 2026-12-01 or 2026-12-01T08:00:00Z.'),
        limit,
      },
      annotations: read,
    },
    (a) =>
      run('list_new_signups', a, () => {
        const ms = Date.parse(a.since);
        if (!/^\d{4}-\d{2}-\d{2}/.test(a.since) || Number.isNaN(ms)) throw new DbError('bad_since');
        return db.rpc('mcp_list_new_signups', { p_since: new Date(ms).toISOString(), p_limit: a.limit ?? 200, p_test_only: t });
      }),
  );

  server.registerTool(
    'list_inactive_students',
    {
      title: 'Inactive students',
      description:
        'Students not seen in the portal for more than `days` days who completed at least `min_lessons` lessons, ' +
        'most recently seen first: name, email, phone, last login, days inactive, lessons completed, email opt-out status.',
      inputSchema: {
        days: z.number().int().min(1).max(3650).describe('Not seen for more than this many days.'),
        min_lessons: z.number().int().min(0).max(500).optional().describe('Default 0.'),
        limit,
      },
      annotations: read,
    },
    (a) =>
      run('list_inactive_students', a, () =>
        db.rpc('mcp_list_inactive_students', {
          p_days: a.days,
          p_min_lessons: a.min_lessons ?? 0,
          p_limit: a.limit ?? 200,
          p_test_only: t,
        }),
      ),
  );

  server.registerTool(
    'list_email_optouts',
    {
      title: 'Email opt-outs',
      description:
        'Every address that asked not to get emails: email, name (if it has an account), when, source and reason.',
      inputSchema: {},
      annotations: read,
    },
    () => run('list_email_optouts', {}, () => db.rpc('mcp_list_email_optouts', { p_test_only: t })),
  );

  server.registerTool(
    'list_master_buyers',
    {
      title: 'Master buyers',
      description:
        'People with Master course access: name, email, phone, access status, purchase date, access end date, ' +
        'Master lessons completed, last login. No prices or payment details.',
      inputSchema: {},
      annotations: read,
    },
    () => run('list_master_buyers', {}, () => db.rpc('mcp_list_master_buyers', { p_test_only: t })),
  );

  server.registerTool(
    'lookup_product_access',
    {
      title: 'Product access',
      description:
        'Who has the separately sold products ("practice" = technique demos, "workshops" = the two bonus workshops). ' +
        'Filter by email, by product, by both or by neither. Returns name, email, product, source, granted/expiry dates, active.',
      inputSchema: {
        email: z.string().max(254).optional(),
        product: z.enum(['practice', 'workshops']).optional(),
      },
      annotations: read,
    },
    (a) =>
      run('lookup_product_access', a, () =>
        db.rpc('mcp_product_access', { p_email: a.email ?? null, p_product: a.product ?? null, p_test_only: t }),
      ),
  );

  server.registerTool(
    'backup_status',
    {
      title: 'Backup status',
      description:
        'The daily database backup: when it last ran, whether it succeeded, hours since the last good run, ' +
        'and which tables were in it with row counts.',
      inputSchema: {},
      annotations: read,
    },
    () => run('backup_status', {}, () => db.rpc('mcp_backup_status', {})),
  );

  // ── write (only these two) ────────────────────────────────────────────────
  server.registerTool(
    'add_email_optout',
    {
      title: 'Add an email opt-out',
      description:
        'Record that an address asked to stop getting emails. From then on every campaign email to that address ' +
        'is blocked, including if the person signs up again later. Safe to repeat. There is no tool that undoes it.',
      inputSchema: {
        email: z.string().max(254),
        reason: z.string().min(1).max(300).describe('What the person asked, in a few words.'),
      },
      annotations: write,
    },
    (a) =>
      run('add_email_optout', a, () =>
        db.rpc('mcp_add_email_optout', { p_email: a.email, p_reason: a.reason, p_token_id: caller.tokenId, p_test_only: t }),
      ),
  );

  server.registerTool(
    'add_master_interest',
    {
      title: 'Add Master interest',
      description:
        'Record that a person showed interest in the Master course, with a short note. Each call adds a note; ' +
        'earlier notes for the same email are kept.',
      inputSchema: {
        email: z.string().max(254),
        note: z.string().min(1).max(1000).describe('What they said or asked.'),
      },
      annotations: { ...write, idempotentHint: false },
    },
    (a) =>
      run('add_master_interest', a, () =>
        db.rpc('mcp_add_master_interest', { p_email: a.email, p_note: a.note, p_token_id: caller.tokenId, p_test_only: t }),
      ),
  );

  return server;
}
