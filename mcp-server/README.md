# MCP server of the portal — `/api/mcp`

Lets Hillel's assistant bots connect once (URL + secret token) and ask the portal
questions through a fixed list of tools, instead of someone running scripts.

- **URL (production):** `https://www.therapist-home.com/api/mcp`
- **Transport:** MCP over Streamable HTTP (stateless, JSON responses), official
  `@modelcontextprotocol/sdk`.
- **Header on every request:** `Authorization: Bearer <token>`. Anything else gets 401.
- **Region:** `vercel.json` pins functions to `bom1` (Mumbai), next to the database
  (`ap-south-1`). From the default US region every tool call took over a second.

## Tools

| Tool | What it returns |
|------|-----------------|
| `find_student(email \| phone \| name)` | name, email, phone, signup date, last login, lessons completed, email opt-out status |
| `lesson_progress_summary(group_by)` | counts only: students by lessons completed, by last-login window (0-14 / 15-45 / 45+ days), or both |
| `list_new_signups(since, limit?)` | students who signed up since a date |
| `list_inactive_students(days, min_lessons?, limit?)` | students not seen for more than N days |
| `list_email_optouts()` | every address that asked not to get emails |
| `list_master_buyers()` | Master buyers (no prices, no payment details) |
| `lookup_product_access(email?, product?)` | who has the separate `practice` / `workshops` products |
| `backup_status()` | when the daily backup last ran, and which tables were in it |
| `add_email_optout(email, reason)` | **write** — blocks every future campaign email to the address |
| `add_master_interest(email, note)` | **write** — adds a "interested in the Master" note |

There is no SQL tool and no way to reach a table directly. `lessons_completed` counts the
free practitioner course. `last_login` is the latest of sign-in, portal visit and lesson activity.

## Environment variables (Vercel)

| Variable | Where | What |
|----------|-------|------|
| `MCP_ACCESS_TOKEN` | Production | the token the bots use (32+ characters) |
| `MCP_ACCESS_TOKEN_NEXT` | Production | second valid token, for rotation |
| `MCP_EXTRA_TOKENS` | Production, optional | `label:token,label:token` — one token per bot, the label shows in the audit log |
| `MCP_TEST_TOKEN` | Preview | sees and writes **only** test accounts (`.test`, `@example.com`) |
| `SUPABASE_URL` | both | `https://eimcudmlfjlyxjyrdcgc.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | both | service key. Stays on the server: never returned, never logged |

**Rotating the token with no downtime:** put a new token in `MCP_ACCESS_TOKEN_NEXT` and
redeploy → move the bots to it → copy it into `MCP_ACCESS_TOKEN`, empty `_NEXT`, redeploy.

## Safety rules built in

- Every tool call is written to `mcp_audit_log` (time, token id, tool, arguments, row count)
  **before** it runs. If that write fails, the call is refused.
- 60 calls per minute per token, counted in the database (so it holds across serverless instances).
- The database functions return a fixed column list; the server additionally strips any field
  whose name looks like a password, token, key, price or payment detail.
- Errors reach the caller only as fixed sentences. Database error text stays inside.

## Working on it

```bash
cd mcp-server
npm install
npm run typecheck
npm test            # builds ../api/mcp.js, then unit tests with a fake database
npm run test:e2e    # needs MCP_URL + MCP_TEST_TOKEN (+ VERCEL_BYPASS for a protected preview)
```

`api/mcp.js` is the built bundle and is committed, because the site has no build step.
After any change in `src/`, run `npm run build` and commit both.
