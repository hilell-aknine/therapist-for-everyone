// End-to-end test of a running /api/mcp, with the official MCP client.
//
// It uses the TEST token, which the database confines to test accounts (emails
// ending in .test or @example.com). Every assertion below also checks that no
// other address ever comes back, so no real student data is read or written.
//
//   MCP_URL          e.g. https://<preview>.vercel.app/api/mcp  or  http://127.0.0.1:8787/api/mcp
//   MCP_TEST_TOKEN   the test token
//   VERCEL_BYPASS    optional: Vercel "protection bypass" secret, for protected previews
//   RUN_RATE_LIMIT=1 optional: also fire 60+ calls to prove the per-minute limit
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const URL_ = process.env.MCP_URL;
const TOKEN = process.env.MCP_TEST_TOKEN;
const BYPASS = process.env.VERCEL_BYPASS;
const TEST_EMAIL = 'test-community@beit-hametaplim.test';
const TEST_ADDRESS = /(@example\.com|\.test)$/i;
const FORBIDDEN = /pass(word)?|secret|token|api_?key|card|cvv|price|amount|payment|signature|id_number|contract/i;

assert.ok(URL_ && TOKEN, 'set MCP_URL and MCP_TEST_TOKEN');
const extra = BYPASS ? { 'x-vercel-protection-bypass': BYPASS } : {};

let client;
before(async () => {
  client = new Client({ name: 'bvm-mcp-e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}`, ...extra } },
    }),
  );
});
after(() => client?.close());

async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
}

/** Every email anywhere in a result must be a test address, and no forbidden field may exist. */
function assertSafe(value, where) {
  if (Array.isArray(value)) return value.forEach((v) => assertSafe(v, where));
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assert.doesNotMatch(k, FORBIDDEN, `${where}: forbidden field ${k}`);
      if (k === 'email' && v != null) assert.match(String(v), TEST_ADDRESS, `${where}: non-test address returned`);
      assertSafe(v, where);
    }
  }
}

test('rejects a request without a valid token (401)', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...extra };
  assert.equal((await fetch(URL_, { method: 'POST', headers, body })).status, 401);
  const wrong = { ...headers, Authorization: 'Bearer not-the-token-not-the-token-not-the-token' };
  assert.equal((await fetch(URL_, { method: 'POST', headers: wrong, body })).status, 401);
  assert.equal((await fetch(URL_, { headers })).status, 401);
});

test('lists exactly the ten tools', async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 10);
  assert.ok(!tools.some((t) => /sql|query/i.test(t.name)));
});

let student;
test('find_student: by email, phone and name', async () => {
  const byEmail = await call('find_student', { email: TEST_EMAIL });
  assert.equal(byEmail.isError, false, byEmail.text);
  assert.equal(byEmail.data.length, 1);
  student = byEmail.data[0];
  assertSafe(byEmail.data, 'find_student');
  for (const k of ['name', 'email', 'phone', 'signup_date', 'last_login', 'lessons_completed', 'email_opt_out']) {
    assert.ok(k in student, `missing ${k}`);
  }
  assert.equal(student.email.toLowerCase(), TEST_EMAIL);
  assert.equal(typeof student.lessons_completed, 'number');

  if (student.name) {
    const byName = await call('find_student', { name: student.name.slice(0, 4) });
    assertSafe(byName.data, 'find_student(name)');
    assert.ok(byName.data.some((s) => s.email.toLowerCase() === TEST_EMAIL));
  }
  if (student.phone) {
    const byPhone = await call('find_student', { phone: student.phone });
    assertSafe(byPhone.data, 'find_student(phone)');
    assert.ok(byPhone.data.some((s) => s.email.toLowerCase() === TEST_EMAIL));
  }
  assert.equal((await call('find_student', {})).isError, true);
  // a real-looking address is invisible to the test token
  assert.deepEqual((await call('find_student', { email: 'someone@gmail.com' })).data, []);
  // wildcards in a name are treated as text, not as "match everyone"
  assert.deepEqual((await call('find_student', { name: '%%' })).data, []);
});

test('lesson_progress_summary: counts only', async () => {
  for (const group_by of ['lessons', 'last_login', 'both']) {
    const r = await call('lesson_progress_summary', { group_by });
    assert.equal(r.isError, false, r.text);
    assert.ok(r.data.total_students >= 1 && r.data.total_students <= 20, 'test accounts only');
    assert.doesNotMatch(r.text, /@|name|phone/i);
    if (group_by !== 'last_login') {
      assert.equal(r.data.by_lessons_completed.reduce((n, x) => n + x.students, 0), r.data.total_students);
    }
    if (group_by !== 'lessons') {
      assert.deepEqual(r.data.by_last_login.map((x) => x.window), ['0-14 days', '15-45 days', '45+ days']);
      assert.equal(r.data.by_last_login.reduce((n, x) => n + x.students, 0), r.data.total_students);
    }
  }
});

test('list_new_signups', async () => {
  const r = await call('list_new_signups', { since: '2026-01-01' });
  assert.equal(r.isError, false, r.text);
  assertSafe(r.data, 'list_new_signups');
  assert.ok(r.data.rows.some((s) => s.email.toLowerCase() === TEST_EMAIL));
  assert.equal(r.data.total, r.data.rows.length);
  const future = await call('list_new_signups', { since: '2099-01-01' });
  assert.deepEqual(future.data, { total: 0, rows: [] });
  assert.equal((await call('list_new_signups', { since: '2026-01-01', limit: 1 })).data.rows.length, 1);
});

test('list_inactive_students', async () => {
  const r = await call('list_inactive_students', { days: 1, min_lessons: 0 });
  assert.equal(r.isError, false, r.text);
  assertSafe(r.data, 'list_inactive_students');
  for (const s of r.data.rows) assert.ok(s.days_inactive >= 1);
  const none = await call('list_inactive_students', { days: 1, min_lessons: 400 });
  assert.equal(none.data.total, 0);
});

test('list_master_buyers and lookup_product_access', async () => {
  const buyers = await call('list_master_buyers');
  assert.equal(buyers.isError, false, buyers.text);
  assertSafe(buyers.data, 'list_master_buyers');
  for (const args of [{}, { email: TEST_EMAIL }, { product: 'practice' }, { email: TEST_EMAIL, product: 'workshops' }]) {
    const r = await call('lookup_product_access', args);
    assert.equal(r.isError, false, r.text);
    assertSafe(r.data, 'lookup_product_access');
  }
});

test('backup_status', async () => {
  const r = await call('backup_status');
  assert.equal(r.isError, false, r.text);
  assert.equal(typeof r.data.recorded, 'boolean');
  if (r.data.recorded) {
    assert.ok(r.data.last_run_at);
    assert.ok(Array.isArray(r.data.tables) && r.data.tables.length > 10);
    assert.doesNotMatch(r.text, /@/);
  }
});

test('add_email_optout: blocks the address, is repeatable, refuses real addresses', async () => {
  const first = await call('add_email_optout', { email: `  ${TEST_EMAIL.toUpperCase()} `, reason: 'בדיקה אוטומטית של שרת ה-MCP' });
  assert.equal(first.isError, false, first.text);
  assert.equal(first.data.email, TEST_EMAIL);
  assert.ok(['added', 'already_opted_out'].includes(first.data.status));
  assert.equal(first.data.campaign_emails_blocked, true);
  assert.equal(first.data.has_portal_account, true);

  const again = await call('add_email_optout', { email: TEST_EMAIL, reason: 'שוב' });
  assert.equal(again.data.status, 'already_opted_out');

  const list = await call('list_email_optouts');
  assertSafe(list.data, 'list_email_optouts');
  assert.ok(list.data.some((o) => o.email === TEST_EMAIL && o.reason));
  assert.equal((await call('find_student', { email: TEST_EMAIL })).data[0].email_opt_out, true);

  // an address with no account can be blocked too
  const stranger = await call('add_email_optout', { email: 'never-signed-up@example.com', reason: 'בדיקה' });
  assert.equal(stranger.data.has_portal_account, false);

  for (const email of ['someone@gmail.com', 'not-an-email', '']) {
    assert.equal((await call('add_email_optout', { email, reason: 'x' })).isError, true, email);
  }
});

test('add_master_interest', async () => {
  const r = await call('add_master_interest', { email: TEST_EMAIL, note: 'בדיקה אוטומטית: שאל על מסלול עם מבחן' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.status, 'added');
  assert.equal(r.data.has_portal_account, true);
  assert.ok(r.data.notes_for_this_email >= 1);
  assert.equal((await call('add_master_interest', { email: 'someone@gmail.com', note: 'x' })).isError, true);
  assert.equal((await call('add_master_interest', { email: TEST_EMAIL, note: '   ' })).isError, true);
});

test('rate limit: 60 calls per minute per token', { skip: process.env.RUN_RATE_LIMIT !== '1' }, async () => {
  const results = await Promise.all(Array.from({ length: 70 }, () => call('backup_status')));
  const limited = results.filter((r) => r.isError && /Rate limit reached/.test(r.text)).length;
  const ok = results.filter((r) => !r.isError).length;
  assert.ok(limited >= 10, `expected at least 10 refused, got ${limited}`);
  assert.ok(ok <= 60, `at most 60 may pass in a minute, ${ok} passed`);
  assert.equal(ok + limited, 70);
});
