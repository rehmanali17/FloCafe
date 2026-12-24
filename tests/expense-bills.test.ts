/**
 * Expense bills: schema, permissions, upload validation, dedupe, limits, soft removal,
 * replacement carry-over, list filter and the shift reconciliation feed.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/expense-bills.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-expense-bills-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const request = require('supertest');
const jwt = require('jsonwebtoken');
const {
  initTestDb,
  createApp,
  seedOwnerUser,
  seedManagerUser,
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  resetCounters,
  now,
} = require('./helpers/test-setup');
const { MIGRATIONS } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { expenseRoutes } = require('../main/routes/expenses');
const { expenseAttachmentRoutes } = require('../main/routes/expense-attachments');
const bills = require('../main/services/expense-attachments');
const { STAFF_ACTIVITY_COLUMNS } = require('../main/services/removal/people');
const { EXPENSE_BILL_MAX_BYTES } = require('../shared/expense-bills');

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const pdf = (marker: string) =>
  Buffer.from(`%PDF-1.4\n% ${marker}\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n`).toString(
    'base64',
  );

function seedRoleUser(db: any, label: string, role: string): Record<string, string> {
  const userId = `${label}-user`;
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at)
    VALUES (?, ?, ?, 'unused-test-hash', ?, 1, ?, ?)`).run(
    userId,
    label,
    `${label}@test.local`,
    role,
    now(),
    now(),
  );
  return {
    Authorization: `Bearer ${jwt.sign({ userId, role }, getJWTSecret(), { expiresIn: '1h' })}`,
  };
}

async function main(): Promise<number> {
  resetCounters();
  console.log('Expense bills test');
  console.log('='.repeat(50));

  const migration = MIGRATIONS.find((entry: any) => entry.name === 'add_expense_attachments');
  assertOrThrow(migration, 'the expense bills migration is registered');
  assertEqualOrThrow(migration.version, 153, 'the expense bills migration is version 153');

  const db = initTestDb();
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name),
  );
  assertOrThrow(tables.has('expense_attachments'), 'expense_attachments exists');
  assertOrThrow(tables.has('expense_attachment_files'), 'expense_attachment_files exists');
  const staffColumns = STAFF_ACTIVITY_COLUMNS.map(
    ([table, column]: string[]) => `${table}.${column}`,
  );
  assertOrThrow(
    staffColumns.includes('expense_attachments.created_by') &&
      staffColumns.includes('expense_attachments.removed_by'),
    'bill authorship counts as staff activity',
  );

  seedOwnerUser(db);
  const manager = seedManagerUser(db).authHeader;
  const cashier = seedRoleUser(db, 'bill-cashier', 'cashier');
  const app = createApp({
    '/api/expenses': [expenseAttachmentRoutes, expenseRoutes],
  });

  const category = await request(app)
    .post('/api/expenses/categories')
    .set(manager)
    .set('Idempotency-Key', 'bill-cat')
    .send({ name: 'Bill fixtures' });
  const createExpense = async (key: string, description: string) => {
    const response = await request(app)
      .post('/api/expenses')
      .set(manager)
      .set('Idempotency-Key', key)
      .send({
        category_id: category.body.category.id,
        description,
        amount_minor: 10000,
        incurred_on: (await request(app).get('/api/expenses/context').set(manager)).body
          .business_date,
      });
    assertEqualOrThrow(response.status, 201, `fixture expense ${description} is created`);
    return response.body.expense.id as string;
  };
  const expenseId = await createExpense('bill-exp-1', 'Vegetables');
  const otherExpenseId = await createExpense('bill-exp-2', 'Cleaning supplies');
  const upload = (id: string, data: string, user = manager, name = 'bill.png') =>
    request(app)
      .post(`/api/expenses/${id}/bills`)
      .set(user)
      .send({ file_name: name, data_base64: data });

  // ── Authentication and permissions ──
  for (const [method, url] of [
    ['get', `/api/expenses/${expenseId}/bills`],
    ['post', `/api/expenses/${expenseId}/bills`],
    ['get', `/api/expenses/${expenseId}/bills/x/content`],
    ['delete', `/api/expenses/${expenseId}/bills/x`],
    ['get', '/api/expenses/shift-sessions/1/bills'],
  ] as Array<[string, string]>) {
    const response = await (request(app) as any)[method](url).send({});
    assertEqualOrThrow(response.status, 401, `${method.toUpperCase()} ${url} needs authentication`);
  }
  assertEqualOrThrow(
    (await request(app).get(`/api/expenses/${expenseId}/bills`).set(cashier)).status,
    403,
    'a cashier cannot view bills by default',
  );
  assertEqualOrThrow(
    (await upload(expenseId, PNG_BASE64, cashier)).status,
    403,
    'a cashier cannot attach bills by default',
  );

  // ── Validation ──
  const notBase64 = await upload(expenseId, '***');
  assertEqualOrThrow(notBase64.status, 400, 'invalid base64 is refused');
  assertEqualOrThrow(notBase64.body.code, 'bill_data_invalid', 'invalid base64 names its code');
  const text = await upload(expenseId, Buffer.from('just some text').toString('base64'));
  assertEqualOrThrow(text.body.code, 'bill_type_unsupported', 'a text file is not a bill');
  const huge = await upload(
    expenseId,
    Buffer.alloc(EXPENSE_BILL_MAX_BYTES + 1, 0x25).toString('base64'),
  );
  assertEqualOrThrow(huge.body.code, 'bill_too_large', 'a file over 5 MB is refused');
  assertEqualOrThrow(
    (await upload('missing-expense', PNG_BASE64)).status,
    404,
    'a bill needs an existing expense',
  );

  // ── Attach, dedupe, read ──
  const first = await upload(expenseId, PNG_BASE64, manager, 'receipt\u0000<x>.png');
  assertEqualOrThrow(first.status, 201, 'a manager attaches a PNG bill');
  assertEqualOrThrow(
    first.body.bill.mime_type,
    'image/png',
    'the type comes from the file content',
  );
  assertEqualOrThrow(first.body.bill.file_name, 'receiptx.png', 'the file name is sanitized');
  const repeat = await upload(expenseId, PNG_BASE64);
  assertEqualOrThrow(repeat.status, 200, 'the same file again is not a new bill');
  assertEqualOrThrow(repeat.body.created, false, 'a repeat upload reports created: false');
  assertEqualOrThrow(
    repeat.body.bill.id,
    first.body.bill.id,
    'a repeat upload returns the existing bill',
  );

  const content = await request(app)
    .get(`/api/expenses/${expenseId}/bills/${first.body.bill.id}/content`)
    .set(manager)
    .buffer(true)
    .parse((res: any, done: any) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
  assertEqualOrThrow(content.status, 200, 'the bill content downloads');
  assertEqualOrThrow(content.headers['content-type'], 'image/png', 'the stored type is served');
  assertEqualOrThrow(content.headers['x-content-type-options'], 'nosniff', 'sniffing is disabled');
  assertOrThrow(
    String(content.headers['content-disposition']).startsWith('attachment;'),
    'bills download as attachments',
  );
  assertOrThrow(
    content.body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    'the served bytes are the PNG',
  );

  const pdfBill = await upload(expenseId, pdf('one'), manager, 'invoice.pdf');
  assertEqualOrThrow(pdfBill.body.bill.mime_type, 'application/pdf', 'a PDF bill is accepted');

  // ── List counts and the bill filter ──
  const list = await request(app).get('/api/expenses').set(manager);
  const row = list.body.expenses.find((expense: any) => expense.id === expenseId);
  assertEqualOrThrow(row.bill_count, 2, 'the list carries the live bill count');
  const withBills = await request(app).get('/api/expenses?bills=with').set(manager);
  assertEqualOrThrow(
    withBills.body.expenses.map((expense: any) => expense.id).join(','),
    expenseId,
    'bills=with lists only expenses with a bill',
  );
  const withoutBills = await request(app).get('/api/expenses?bills=without').set(manager);
  assertEqualOrThrow(
    withoutBills.body.expenses.map((expense: any) => expense.id).join(','),
    otherExpenseId,
    'bills=without lists the expenses missing a bill',
  );
  assertEqualOrThrow(
    (await request(app).get('/api/expenses?bills=maybe').set(manager)).status,
    400,
    'an unknown bill filter is refused',
  );

  // ── Per-expense limit ──
  for (let i = 0; i < 3; i += 1) await upload(expenseId, pdf(`extra-${i}`), manager, 'x.pdf');
  const overLimit = await upload(expenseId, pdf('sixth'), manager, 'x.pdf');
  assertEqualOrThrow(overLimit.status, 409, 'a sixth bill is refused');
  assertEqualOrThrow(overLimit.body.code, 'bill_limit_reached', 'the limit names its code');

  // ── Soft removal ──
  const removed = await request(app)
    .delete(`/api/expenses/${expenseId}/bills/${pdfBill.body.bill.id}`)
    .set(manager);
  assertEqualOrThrow(removed.status, 200, 'a manager removes a bill');
  const afterRemoval = await request(app).get(`/api/expenses/${expenseId}/bills`).set(manager);
  assertEqualOrThrow(afterRemoval.body.bills.length, 4, 'a removed bill leaves the list');
  assertEqualOrThrow(
    (
      await request(app)
        .get(`/api/expenses/${expenseId}/bills/${pdfBill.body.bill.id}/content`)
        .set(manager)
    ).status,
    404,
    'a removed bill is no longer served',
  );
  const link = db
    .prepare('SELECT removed_at, removed_by FROM expense_attachments WHERE id = ?')
    .get(pdfBill.body.bill.id);
  assertOrThrow(
    link?.removed_at && link?.removed_by,
    'removal stamps the link instead of deleting it',
  );
  const audits = db
    .prepare(
      "SELECT action FROM audit_log WHERE action IN ('expense_bill.created', 'expense_bill.deleted')",
    )
    .all()
    .map((entry: { action: string }) => entry.action);
  assertEqualOrThrow(
    audits.filter((action: string) => action === 'expense_bill.created').length,
    5,
    'each new bill is audited once, repeats are not',
  );
  assertOrThrow(audits.includes('expense_bill.deleted'), 'the removal is audited');

  // ── Replacement carries bills; the replaced record is read-only ──
  const replaced = await request(app)
    .post(`/api/expenses/${expenseId}/replace`)
    .set(manager)
    .set('Idempotency-Key', 'bill-replace')
    .send({
      category_id: category.body.category.id,
      description: 'Vegetables (corrected)',
      amount_minor: 12000,
      incurred_on: row.incurred_on,
      reason: 'Wrong amount',
    });
  assertEqualOrThrow(replaced.status, 201, 'the expense is replaced');
  const replacementId = replaced.body.expense.id;
  const carried = await request(app).get(`/api/expenses/${replacementId}/bills`).set(manager);
  assertEqualOrThrow(carried.body.bills.length, 4, 'the replacement starts with the live bills');
  const sharedFiles = db.prepare('SELECT COUNT(*) AS n FROM expense_attachment_files').get();
  assertEqualOrThrow(Number(sharedFiles.n), 5, 'carried bills share the stored files');
  const lateUpload = await upload(expenseId, pdf('late'), manager, 'late.pdf');
  assertEqualOrThrow(lateUpload.status, 409, 'a replaced expense takes no new bills');
  assertEqualOrThrow(
    lateUpload.body.code,
    'expense_not_active',
    'the inactive expense names its code',
  );
  assertEqualOrThrow(
    (await request(app).get(`/api/expenses/${expenseId}/bills`).set(manager)).body.bills.length,
    4,
    'the replaced expense keeps its bills for history',
  );

  // ── Shift reconciliation feed ──
  const sessionId = Number(
    db
      .prepare(`INSERT INTO cash_sessions (opened_by, opened_at, opening_float_cents, status)
        VALUES ('mgr-test-001', ?, 20000, 'open')`)
      .run(now()).lastInsertRowid,
  );
  const cash = await request(app)
    .post(`/api/expenses/${replacementId}/payments`)
    .set(manager)
    .set('Idempotency-Key', 'bill-cash')
    .send({ amount_minor: 5000, method: 'cash' });
  assertEqualOrThrow(cash.status, 201, 'the fixture cash payment is recorded');
  await request(app)
    .post(`/api/expenses/${otherExpenseId}/payments`)
    .set(manager)
    .set('Idempotency-Key', 'bill-cash-2')
    .send({ amount_minor: 2500, method: 'cash' });
  await request(app)
    .post(`/api/expenses/${otherExpenseId}/payments`)
    .set(manager)
    .set('Idempotency-Key', 'bill-card')
    .send({ amount_minor: 2500, method: 'card' });
  const shift = await request(app)
    .get(`/api/expenses/shift-sessions/${sessionId}/bills`)
    .set(manager);
  assertEqualOrThrow(shift.status, 200, 'the shift feed loads');
  const shiftRow = (id: string) =>
    shift.body.payments.find((entry: any) => entry.expense_id === id);
  assertEqualOrThrow(shift.body.payments.length, 2, 'only cash payments in this drawer are listed');
  assertEqualOrThrow(shiftRow(replacementId).bill_count, 4, 'the paid expense shows its bills');
  assertEqualOrThrow(
    shiftRow(otherExpenseId).bill_count,
    0,
    'an expense without a bill shows zero',
  );
  assertEqualOrThrow(shiftRow(replacementId).is_reversal, false, 'a payment is not a reversal');
  assertEqualOrThrow(
    (await request(app).get('/api/expenses/shift-sessions/999999/bills').set(manager)).status,
    404,
    'an unknown shift is a 404',
  );
  assertEqualOrThrow(
    (await request(app).get(`/api/expenses/shift-sessions/${sessionId}/bills`).set(cashier)).status,
    403,
    'the shift feed needs expenses.view',
  );

  // ── JSON import cleanup ──
  db.pragma('foreign_keys = OFF');
  db.prepare('DELETE FROM expense_payments WHERE expense_id = ?').run(otherExpenseId);
  db.prepare(
    "INSERT INTO expense_attachments (id, expense_id, file_sha256, file_name, created_by, created_at) SELECT 'orphan', 'gone', file_sha256, 'o.png', created_by, created_at FROM expense_attachments LIMIT 1",
  ).run();
  bills.pruneOrphanedExpenseBills(db);
  db.pragma('foreign_keys = ON');
  assertEqualOrThrow(
    db.prepare("SELECT COUNT(*) AS n FROM expense_attachments WHERE id = 'orphan'").get().n,
    0,
    'bill links without an expense are pruned',
  );

  const { passed, failed } = getResults();
  console.log(`\n${passed} passed, ${failed} failed`);
  return failed;
}

main()
  .then((failed) => process.exit(failed > 0 ? 1 : 0))
  .catch((error) => {
    console.error('Expense bills test failed:', error);
    process.exit(1);
  });
