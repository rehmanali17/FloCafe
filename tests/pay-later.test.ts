/**
 * Pay later (Udhaar): a checkout tender that needs a linked customer, what each customer owes
 * read from their bills, repayments that clear the oldest bills first (cash into the open
 * shift's drawer), voids, refund rules for bills still owed, and the removal safeguard.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/pay-later.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-pay-later-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const request = require('supertest');
const {
  initTestDb,
  createApp,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  seedCustomer,
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  resetCounters,
  closeDatabase,
  now,
} = require('./helpers/test-setup');
const { MIGRATIONS } = require('../main/db');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { payLaterRoutes } = require('../main/routes/pay-later');
const { STAFF_ACTIVITY_COLUMNS } = require('../main/services/removal/people');
const { assessRemoval } = require('../main/services/removal');

async function main(): Promise<number> {
  resetCounters();
  console.log('Pay later test');
  console.log('='.repeat(50));

  const migration = MIGRATIONS.find((entry: any) => entry.name === 'add_pay_later_repayments');
  assertOrThrow(migration, 'the Pay later migration is registered');
  assertEqualOrThrow(migration.version, 158, 'the Pay later migration is version 158');
  const staffColumns = STAFF_ACTIVITY_COLUMNS.map(([t, c]: string[]) => `${t}.${c}`);
  assertOrThrow(
    staffColumns.includes('pay_later_repayments.created_by') &&
      staffColumns.includes('pay_later_repayments.voided_by'),
    'repayment authorship counts as staff activity',
  );

  const db = initTestDb();
  const { authHeader: owner, userId: ownerId } = seedOwnerUser(db);
  const { userId: managerId } = seedManagerUser(db);
  seedCategory(db, 'cat-pl', 'Menu');
  seedProduct(db, 'prod-karahi', 'cat-pl', 'Chicken karahi', 100);
  seedCustomer(db, 'cust-pl', 'Bilal Ahmed', '+923001112233');

  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
    '/api/refunds': refundRoutes,
    '/api/pay-later': payLaterRoutes,
  });
  let key = 0;
  const post = (url: string, body: unknown) =>
    request(app).post(url).set(owner).set('Idempotency-Key', `pay-later-${++key}`).send(body);
  const get = (url: string) => request(app).get(url).set(owner);

  async function newBill(customerId: string | null) {
    const order = await post('/api/orders', {
      type: 'takeaway',
      ...(customerId ? { customer_id: customerId } : {}),
      items: [{ product_id: 'prod-karahi', quantity: 1 }],
    });
    assertEqualOrThrow(order.status, 201, 'the order is placed');
    const bill = await post('/api/bills/generate', { order_id: order.body.order.id });
    return bill.body.bill;
  }
  const account = async () => (await get('/api/pay-later/customers/cust-pl')).body.account;

  // ── Checkout ──
  const anonymous = await newBill(null);
  const refused = await post(`/api/bills/${anonymous.id}/payments`, {
    payments: [{ method: 'pay_later', amount: 100 }],
  });
  assertEqualOrThrow(refused.status, 400, 'Pay later without a customer is refused');
  assertEqualOrThrow(
    refused.body.display_code,
    'pay_later_customer_required',
    'the refusal says a customer is needed',
  );

  const first = await newBill('cust-pl');
  const mixed = await post(`/api/bills/${first.id}/payments`, {
    payments: [
      { method: 'cash', amount: 40 },
      { method: 'pay_later', amount: 60 },
    ],
  });
  assertEqualOrThrow(mixed.status, 200, 'part cash, part Pay later is accepted');
  assertEqualOrThrow(mixed.body.bill.payment_status, 'paid', 'the bill is settled');
  const firstLines = db
    .prepare('SELECT payment_details FROM bills WHERE id = ?')
    .get(first.id).payment_details;
  assertOrThrow(
    JSON.parse(firstLines).some((line: any) => line.method === 'pay_later' && line.amount === 60),
    'the Pay later line is kept on the bill',
  );
  const order = db.prepare('SELECT status FROM orders WHERE id = ?').get(first.order_id);
  assertEqualOrThrow(order.status, 'completed', 'the order completes as Pay later');

  const second = await newBill('cust-pl');
  assertEqualOrThrow(
    (
      await post(`/api/bills/${second.id}/payments`, {
        payments: [{ method: 'pay_later', amount: 100 }],
      })
    ).status,
    200,
    'a whole bill can go on Pay later',
  );
  let acct = await account();
  assertEqualOrThrow(acct.outstanding_minor, 16000, 'the customer owes both Pay later amounts');
  assertEqualOrThrow(acct.bills.length, 2, 'both bills are listed');
  assertEqualOrThrow(acct.bills[1].status, 'unpaid', 'the older bill is unpaid');
  const balances = (await get('/api/pay-later/balances')).body.balances;
  assertEqualOrThrow(balances.length, 1, 'one customer owes');
  assertEqualOrThrow(balances[0].unpaid_bills, 2, 'with two bills still owed');

  // ── Repayments ──
  const url = '/api/pay-later/customers/cust-pl/repayments';
  assertEqualOrThrow(
    (await post(url, { amount_minor: 16001, method: 'card' })).body.code,
    'repayment_exceeds_balance',
    'a repayment cannot be more than is owed',
  );
  assertEqualOrThrow(
    (await post(url, { amount_minor: 7000, method: 'cash' })).body.code,
    'cash_session_required',
    'cash needs an open shift',
  );
  const session = db
    .prepare(
      `INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status)
       VALUES (?, 'Owner', ?, 0, 'open')`,
    )
    .run(ownerId, now()).lastInsertRowid;
  const cash = await post(url, { amount_minor: 7000, method: 'cash', request_key: 'repay-1' });
  assertEqualOrThrow(cash.status, 201, 'a cash repayment is recorded');
  acct = cash.body.account;
  assertEqualOrThrow(acct.outstanding_minor, 9000, 'what is owed goes down');
  assertEqualOrThrow(acct.bills[1].status, 'repaid', 'the oldest bill is cleared first');
  assertEqualOrThrow(acct.bills[0].status, 'partly_repaid', 'the rest goes to the next bill');
  assertEqualOrThrow(acct.bills[0].outstanding_minor, 9000, 'the newer bill still owes 90');
  const movements = () =>
    db
      .prepare(
        `SELECT movement_type, amount_cents FROM cash_drawer_movements WHERE cash_session_id = ?
         ORDER BY id`,
      )
      .all(session);
  assertEqualOrThrow(movements().length, 1, 'cash goes into the drawer');
  assertEqualOrThrow(movements()[0].movement_type, 'pay_in', 'as a pay-in, not a sale');
  const replay = await post(url, { amount_minor: 7000, method: 'cash', request_key: 'repay-1' });
  assertEqualOrThrow(
    replay.body.repayment.id,
    cash.body.repayment.id,
    'a retry is not recorded twice',
  );
  assertEqualOrThrow(movements().length, 1, 'a retry moves no more cash');
  const card = await post(url, { amount_minor: 1000, method: 'card', note: 'Paid at the counter' });
  assertEqualOrThrow(card.status, 201, 'a card repayment is recorded');
  assertEqualOrThrow(card.body.account.outstanding_minor, 8000, 'card repayments count too');

  const voidUrl = `/api/pay-later/repayments/${cash.body.repayment.id}/void`;
  assertEqualOrThrow(
    (await post(voidUrl, {})).body.code,
    'reason_required',
    'voiding needs a reason',
  );
  const voided = await post(voidUrl, { reason: 'Entered on the wrong customer' });
  assertEqualOrThrow(voided.status, 200, 'a repayment can be voided');
  assertEqualOrThrow(voided.body.account.outstanding_minor, 15000, 'a void restores what is owed');
  assertEqualOrThrow(movements()[1].movement_type, 'pay_out', 'the cash is paid back out');
  assertEqualOrThrow(
    (await post(voidUrl, { reason: 'again' })).body.code,
    'repayment_voided',
    'a repayment is voided once',
  );
  assertEqualOrThrow(
    (await post(url, { amount_minor: 5000, method: 'cash' })).status,
    201,
    'the customer pays 50 again',
  );

  // ── Refunds of bills still owed ──
  acct = await account();
  assertEqualOrThrow(acct.outstanding_minor, 10000, 'repayments cleared the older bill first');
  assertEqualOrThrow(acct.bills[0].status, 'unpaid', 'the newer bill is still owed in full');
  const refund = (billId: number, body: Record<string, unknown>) =>
    post('/api/refunds', {
      bill_id: billId,
      override_pin: '1234',
      approver_id: managerId,
      reason: 'Wrong dish',
      ...body,
    });
  assertEqualOrThrow(
    (await refund(second.id, { amount: 50, method: 'cash' })).body.display_code,
    'pay_later_refund_first',
    'no cash back for a bill the customer has not paid',
  );
  const cancelled = await refund(second.id, { amount: 40, method: 'pay_later' });
  assertEqualOrThrow(cancelled.status, 201, 'a Pay later refund cancels part of what is owed');
  assertEqualOrThrow((await account()).outstanding_minor, 6000, 'the customer owes 40 less');
  assertEqualOrThrow(
    (await post(url, { amount_minor: 1000, method: 'card' })).body.account.outstanding_minor,
    5000,
    'the customer pays 10 more by card',
  );
  assertEqualOrThrow(
    (await refund(second.id, { amount: 55, method: 'pay_later' })).body.display_code,
    'pay_later_refund_exceeds_due',
    'a Pay later refund cannot cancel more than is owed',
  );
  assertEqualOrThrow(
    (await refund(first.id, { amount: 10, method: 'cash' })).status,
    201,
    'a repaid bill refunds in cash as usual',
  );

  // ── Safeguards ──
  const blockers = assessRemoval('customer', 'cust-pl', ownerId, db).blockers.map(
    (blocker: { key: string }) => blocker.key,
  );
  assertOrThrow(blockers.includes('pay_later_owed'), 'a customer who owes cannot be erased');
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('require_open_shift', 'true')",
  ).run();
  db.prepare("UPDATE cash_sessions SET status = 'closed' WHERE id = ?").run(session);
  const shiftless = await newBill('cust-pl');
  assertEqualOrThrow(
    (
      await post(`/api/bills/${shiftless.id}/payments`, {
        payments: [{ method: 'pay_later', amount: 100 }],
      })
    ).status,
    200,
    'Pay later is not cash, so it needs no open shift',
  );
  assertEqualOrThrow(
    (await request(app).get('/api/pay-later/balances')).status,
    401,
    'sign-in is required',
  );
  const audit = db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'pay_later_repayment.%'")
    .get();
  assertEqualOrThrow(audit.n, 5, 'repayments and voids are audited once each');

  closeDatabase();
  fs.rmSync(testDir, { recursive: true, force: true });
  const { passed, failed } = getResults();
  console.log(`\n${passed} passed, ${failed} failed`);
  return failed;
}

main()
  .then((failed) => process.exit(failed > 0 ? 1 : 0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
