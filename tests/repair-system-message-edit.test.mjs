import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Exercise the production SQL and validation with SQLite; notification imports
// are not needed because editing an existing message must not resend alerts.
const source = readFileSync(new URL('../cloudflare/lib/repair-tickets.js', import.meta.url), 'utf8');
const isolated = source.replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, '');
const { updateRepairTicketSystemMessage: update } = await import(`data:text/javascript;base64,${Buffer.from(isolated).toString('base64')}`);

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE repair_tickets (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE repair_ticket_messages (id TEXT PRIMARY KEY, ticket_id TEXT, author_type TEXT, body TEXT, created_at TEXT);
    INSERT INTO repair_tickets VALUES ('ticket-a', 'open'), ('ticket-b', 'open');
    INSERT INTO repair_ticket_messages VALUES ('system-a', 'ticket-a', 'system', '최종 수선비: 90,000원', '2026-12-18'),
      ('customer-a', 'ticket-a', 'customer', '고객 원문', '2026-12-18');`);
  const env = { OALUM_DB: { prepare(sql) { return { bind(...args) {
    const statement = db.prepare(sql);
    return { first: async () => statement.get(...args), run: async () => ({ meta: { changes: Number(statement.run(...args).changes) } }) };
  } }; } } };
  const input = { ticketId: 'ticket-a', messageId: 'system-a', viewerType: 'admin', expectedBody: '최종 수선비: 90,000원', body: '최종 수선비: 52,000원\n배송비: 4,000원\n총입금 금액: 56,000원' };
  return { db, env, input };
}

test('admin corrects existing automatic message and keeps its identity and date', async t => {
  const { db, env, input } = fixture(t);
  assert.deepEqual(await update(env, input), { changed: true });
  const rows = db.prepare('SELECT * FROM repair_ticket_messages').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].body, input.body);
  assert.equal(rows[0].id, 'system-a');
  assert.equal(rows[0].created_at, '2026-12-18');
  assert.equal(rows[1].body, '고객 원문');
  assert.deepEqual(await update(env, { ...input, expectedBody: input.body }), { changed: false });
});

test('customers cannot edit automatic messages', async t => {
  const { env, input } = fixture(t);
  await assert.rejects(update(env, { ...input, viewerType: 'customer' }), { status: 403 });
});
test('admin cannot edit customer messages or messages on another ticket', async t => {
  const { env, input } = fixture(t);
  await assert.rejects(update(env, { ...input, messageId: 'customer-a' }), { status: 403 });
  await assert.rejects(update(env, { ...input, ticketId: 'ticket-b' }), { status: 404 });
});
test('closed tickets remain read only', async t => {
  const { db, env, input } = fixture(t);
  db.exec("UPDATE repair_tickets SET status = 'closed'");
  await assert.rejects(update(env, input), { status: 409 });
});
test('stale edits cannot overwrite newer message text', async t => {
  const { db, env, input } = fixture(t);
  db.exec("UPDATE repair_ticket_messages SET body = '다른 관리자의 수정' WHERE id = 'system-a'");
  await assert.rejects(update(env, input), { status: 409 });
  assert.equal(db.prepare("SELECT body FROM repair_ticket_messages WHERE id = 'system-a'").get().body, '다른 관리자의 수정');
});
test('empty and oversized messages are rejected and markup is sanitized', async t => {
  const { env, input } = fixture(t);
  await assert.rejects(update(env, { ...input, body: ' ' }), { status: 400 });
  await assert.rejects(update(env, { ...input, body: 'x'.repeat(4001) }), { status: 400 });
  await assert.rejects(update(env, { ...input, expectedBody: undefined }), { status: 400 });
  await update(env, { ...input, body: '<script>alert(1)</script><b>52,000원</b>' });
});
