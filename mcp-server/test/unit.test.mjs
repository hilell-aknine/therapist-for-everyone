// Unit tests of the built bundle (../api/mcp.js) with a fake database.
// No network, no real data. Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createHandler } = require('../../api/mcp.js');

const PRIMARY = 'p'.repeat(43);
const NEXT = 'n'.repeat(43);
const TEST = 't'.repeat(43);
const BOT = 'b'.repeat(43);
const SERVICE_KEY = 'service-key-that-must-never-leak-0123456789';

const env = {
  MCP_ACCESS_TOKEN: PRIMARY,
  MCP_ACCESS_TOKEN_NEXT: NEXT,
  MCP_TEST_TOKEN: TEST,
  MCP_EXTRA_TOKENS: `grok:${BOT},bad label:${'x'.repeat(43)},short:abc`,
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
};

/** Fake database: records every call, answers from `answers`. */
function fakeDb(answers = {}) {
  const calls = [];
  return {
    calls,
    async rpc(fn, args) {
      calls.push({ fn, args });
      if (fn === 'mcp_call_begin') return answers.begin ?? { allowed: true, audit_id: 7 };
      if (fn === 'mcp_call_end') return null;
      const a = answers[fn];
      if (typeof a === 'function') return a(args);
      return a ?? [];
    },
  };
}

let server;
let base;
let db = fakeDb();
let handlerEnv = env;

before(async () => {
  server = http.createServer((req, res) => createHandler({ env: handlerEnv, db })(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/mcp`;
});
after(() => server.close());

async function post(body, headers = {}, url = base) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, text, json, headers: res.headers };
}
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const rpc = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const callTool = (name, args = {}, token = PRIMARY) => post(rpc('tools/call', { name, arguments: args }), bearer(token));

test('401 without a token, with a wrong one, or in the wrong place', async () => {
  const list = rpc('tools/list');
  const cases = [
    {},
    { Authorization: '' },
    { Authorization: 'Bearer' },
    { Authorization: 'Bearer wrong-token-wrong-token-wrong-token-wrong' },
    { Authorization: `Basic ${PRIMARY}` },
    { Authorization: `bearer ${PRIMARY}` },
    { Authorization: `Bearer ${PRIMARY} extra` },
    { Authorization: `Bearer ${PRIMARY.slice(0, -1)}` },
    { 'X-Api-Key': PRIMARY },
  ];
  for (const h of cases) {
    const r = await post(list, h);
    assert.equal(r.status, 401, JSON.stringify(h));
    assert.equal(r.headers.get('www-authenticate'), 'Bearer');
  }
  // token in the URL is not accepted
  assert.equal((await post(list, {}, `${base}?token=${PRIMARY}&access_token=${PRIMARY}`)).status, 401);
  // every method is rejected before anything else happens
  for (const method of ['GET', 'DELETE', 'OPTIONS', 'PUT']) {
    assert.equal((await fetch(base, { method })).status, 401, method);
  }
});

test('fails closed when no token is configured, and ignores short tokens', async () => {
  handlerEnv = { ...env, MCP_ACCESS_TOKEN: '', MCP_ACCESS_TOKEN_NEXT: '', MCP_TEST_TOKEN: '', MCP_EXTRA_TOKENS: '' };
  assert.equal((await post(rpc('tools/list'), bearer(''))).status, 401);
  assert.equal((await post(rpc('tools/list'), bearer(PRIMARY))).status, 401);
  handlerEnv = { ...env, MCP_ACCESS_TOKEN: 'short-token' };
  assert.equal((await post(rpc('tools/list'), bearer('short-token'))).status, 401);
  handlerEnv = env;
  // "short:abc" and "bad label:…" from MCP_EXTRA_TOKENS were ignored
  assert.equal((await post(rpc('tools/list'), bearer('abc'))).status, 401);
  assert.equal((await post(rpc('tools/list'), bearer('x'.repeat(43)))).status, 401);
});

test('primary, rotation and per-bot tokens all work; GET is 405', async () => {
  for (const t of [PRIMARY, NEXT, TEST, BOT]) {
    const r = await post(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), bearer(t));
    assert.equal(r.status, 200);
    assert.equal(r.json.result.serverInfo.name, 'beit-hametaplim-portal');
  }
  const get = await fetch(base, { headers: bearer(PRIMARY) });
  assert.equal(get.status, 405);
  assert.equal((await post('{not json', bearer(PRIMARY))).status, 400);
});

test('the tool list is exactly the ten named tools, and none takes SQL', async () => {
  const r = await post(rpc('tools/list'), bearer(PRIMARY));
  assert.equal(r.status, 200);
  const tools = r.json.result.tools;
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      'add_email_optout', 'add_master_interest', 'backup_status', 'find_student', 'lesson_progress_summary',
      'list_email_optouts', 'list_inactive_students', 'list_master_buyers', 'list_new_signups', 'lookup_product_access',
    ],
  );
  for (const t of tools) {
    for (const p of Object.keys(t.inputSchema.properties ?? {})) {
      assert.doesNotMatch(p, /sql|query|table|column|where|select/i, `${t.name}.${p}`);
    }
  }
  const writers = tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name).sort();
  assert.deepEqual(writers, ['add_email_optout', 'add_master_interest']);
  // an unknown tool (a raw SQL attempt) is refused and never reaches the database
  db = fakeDb();
  const sql = await callTool('execute_sql', { query: 'select * from auth.users' });
  assert.ok(sql.json.error || sql.json.result?.isError);
  assert.equal(db.calls.length, 0);
});

test('every call is audited first, with token id, tool and arguments', async () => {
  db = fakeDb({ mcp_find_student: [{ name: 'בדיקה', email: 'a@b.test' }] });
  const r = await callTool('find_student', { email: 'a@b.test' });
  assert.equal(r.json.result.isError, undefined);
  assert.deepEqual(JSON.parse(r.json.result.content[0].text), [{ name: 'בדיקה', email: 'a@b.test' }]);
  assert.deepEqual(db.calls.map((c) => c.fn), ['mcp_call_begin', 'mcp_find_student', 'mcp_call_end']);
  const begin = db.calls[0].args;
  assert.match(begin.p_token_id, /^primary:[0-9a-f]{8}$/);
  assert.equal(begin.p_tool, 'find_student');
  assert.deepEqual(begin.p_args, { email: 'a@b.test' });
  assert.equal(begin.p_limit, 60);
  assert.equal(db.calls[1].args.p_test_only, false);
  assert.deepEqual(db.calls[2].args, { p_audit_id: 7, p_row_count: 1, p_ok: true, p_error: null });
  // the token itself is never sent to the database
  assert.ok(!JSON.stringify(db.calls).includes(PRIMARY));
});

test('the test token is confined to test accounts; a bot token is labelled', async () => {
  db = fakeDb();
  await callTool('list_email_optouts', {}, TEST);
  assert.match(db.calls[0].args.p_token_id, /^test:/);
  assert.equal(db.calls[1].args.p_test_only, true);
  db = fakeDb();
  await callTool('list_master_buyers', {}, BOT);
  assert.match(db.calls[0].args.p_token_id, /^grok:/);
  assert.equal(db.calls[1].args.p_test_only, false);
});

test('rate limit: the tool does not run and the caller is told when to retry', async () => {
  db = fakeDb({ begin: { allowed: false, retry_after: 17 } });
  const r = await callTool('list_master_buyers');
  assert.equal(r.json.result.isError, true);
  assert.match(r.json.result.content[0].text, /60 calls per minute.*17 seconds/);
  assert.deepEqual(db.calls.map((c) => c.fn), ['mcp_call_begin']);
});

test('if the audit log cannot be written, the call is refused', async () => {
  const calls = [];
  db = { calls, async rpc(fn) { calls.push(fn); throw new Error(`boom ${SERVICE_KEY}`); } };
  const r = await callTool('list_master_buyers');
  assert.equal(r.json.result.isError, true);
  assert.deepEqual(calls, ['mcp_call_begin']);
  assert.ok(!r.text.includes(SERVICE_KEY));
});

test('payment details, passwords and tokens are stripped even if the database returned them', async () => {
  db = fakeDb({
    mcp_list_master_buyers: [
      { name: 'x', email: 'x@y.test', price: 2970, card_last4: '1234', password_hash: 'h', access_token: 't',
        payment_notes: 'n', nested: { secret: 's', api_key: 'k', keep: 1 }, contract_url: 'u', signer_id_number: '1' },
    ],
  });
  const r = await callTool('list_master_buyers');
  assert.deepEqual(JSON.parse(r.json.result.content[0].text), [{ name: 'x', email: 'x@y.test', nested: { keep: 1 } }]);
});

test('database errors reach the caller only as a fixed message', async () => {
  db = fakeDb({ mcp_add_email_optout: () => { throw new Error(`relation "auth.users" ${SERVICE_KEY}`); } });
  const r = await callTool('add_email_optout', { email: 'a@b.test', reason: 'asked' });
  assert.equal(r.json.result.isError, true);
  assert.equal(r.json.result.content[0].text, 'The request failed. Nothing was changed.');
  assert.deepEqual(db.calls.at(-1).args, { p_audit_id: 7, p_row_count: 0, p_ok: false, p_error: 'internal_error' });
});

test('input is validated before anything runs', async () => {
  db = fakeDb();
  const bad = [
    ['list_inactive_students', { days: 0 }],
    ['list_inactive_students', { days: '14; drop table profiles' }],
    ['lesson_progress_summary', { group_by: 'email' }],
    ['lookup_product_access', { product: 'master; --' }],
    ['add_email_optout', { email: 'a@b.test' }],
    ['add_master_interest', { email: 'a@b.test', note: '' }],
    ['list_new_signups', {}],
  ];
  for (const [name, args] of bad) {
    const r = await callTool(name, args);
    assert.ok(r.json.error || r.json.result?.isError, name);
  }
  assert.equal(db.calls.filter((c) => !c.fn.startsWith('mcp_call_')).length, 0);
  const since = await callTool('list_new_signups', { since: 'yesterday' });
  assert.match(since.json.result.content[0].text, /since must be a date/);
});

test('no response ever contains a token or the service key', async () => {
  db = fakeDb();
  const texts = [
    (await post(rpc('tools/list'), bearer(PRIMARY))).text,
    (await post(rpc('tools/list'), {})).text,
    (await callTool('backup_status')).text,
    (await post(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }), bearer(PRIMARY))).text,
  ].join('\n');
  for (const secret of [PRIMARY, NEXT, TEST, BOT, SERVICE_KEY]) assert.ok(!texts.includes(secret));
});
