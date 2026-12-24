/**
 * The loyalty program and delivery partner integrations are switched off: loyalty cannot be turned
 * on, reads as off even where the store had it on, and points cannot be spent; partners cannot be
 * connected, and a stored connection is ignored. The shared test setup switches both back on for
 * suites that exercise that code, so this suite clears those switches first.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/loyalty-partners-removed.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-removed-'));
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
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  resetCounters,
  closeDatabase,
  now,
} = require('./helpers/test-setup');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { settingsRoutes } = require('../main/routes/settings');
const { getConnection, connectPartner } = require('../main/services/partners/connections');
const { quoteDelivery } = require('../main/services/partners/dispatch');
const {
  LOYALTY_AVAILABLE_SETTING,
  DELIVERY_PARTNERS_SETTING,
  loyaltyOn,
} = require('../main/services/removed-features');

async function main(): Promise<number> {
  resetCounters();
  console.log('Loyalty and delivery partners removed test');
  console.log('='.repeat(50));

  const db = initTestDb();
  const owner = seedOwnerUser(db).authHeader;
  const ts = now();
  db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(
    LOYALTY_AVAILABLE_SETTING,
    DELIVERY_PARTNERS_SETTING,
  );
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('loyalty_enabled', 'true', ?)",
  ).run(ts);
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('lp-cat', 'Mains', 1)`).run();
  db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, created_at, updated_at)
    VALUES ('lp-p1', 'lp-cat', 'Karahi', 100, 1, ?, ?)`).run(ts, ts);
  db.prepare(`INSERT INTO customers (id, name, phone, is_active, created_at, updated_at)
    VALUES ('lp-c1', 'Ahmed', '+923001234567', 1, ?, ?)`).run(ts, ts);
  db.prepare(`INSERT INTO loyalty_ledger (customer_id, type, amount, description, created_at, updated_at)
    VALUES ('lp-c1', 'credit', 500, 'Earned before removal', ?, ?)`).run(ts, ts);

  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
    '/api/settings': settingsRoutes,
  });
  let key = 0;
  const post = (url: string, body: unknown) =>
    request(app).post(url).set(owner).set('Idempotency-Key', `removed-${++key}`).send(body);

  // ── Loyalty ──
  assertEqualOrThrow(loyaltyOn('true'), false, 'a store that had loyalty on reads it as off');
  const read = await request(app).get('/api/settings/loyalty').set(owner);
  assertEqualOrThrow(read.body.loyalty_enabled, false, 'settings report loyalty as off');
  const enable = await request(app)
    .put('/api/settings/loyalty')
    .set(owner)
    .send({ loyalty_enabled: true });
  assertEqualOrThrow(enable.status, 400, 'loyalty cannot be turned on');
  assertEqualOrThrow(enable.body.code, 'loyalty_unavailable', 'the refusal is named');
  assertEqualOrThrow(
    (await request(app).put('/api/settings/loyalty').set(owner).send({ loyalty_enabled: false }))
      .status,
    200,
    'turning loyalty off still saves',
  );

  const order = await post('/api/orders', {
    type: 'takeaway',
    customer_id: 'lp-c1',
    items: [{ product_id: 'lp-p1', quantity: 1 }],
  });
  assertEqualOrThrow(order.status, 201, 'an order for a customer with points is taken');
  const bill = await post('/api/bills/generate', { order_id: order.body.order.id });
  const billId = bill.body.bill.id;
  const wallet = await post(`/api/bills/${billId}/payment`, {
    method: 'wallet',
    amount: Number(bill.body.bill.total),
  });
  assertEqualOrThrow(wallet.status, 400, 'points cannot be spent');
  assertOrThrow(JSON.stringify(wallet.body).includes('wallet_unavailable'), 'the refusal is named');
  const cash = await post(`/api/bills/${billId}/payment`, {
    method: 'cash',
    amount: Number(bill.body.bill.total),
  });
  assertEqualOrThrow(cash.status, 200, 'the bill is paid normally');
  const earned = db
    .prepare("SELECT COUNT(*) AS n FROM loyalty_ledger WHERE bill_id = ? AND type = 'credit'")
    .get(billId) as { n: number };
  assertEqualOrThrow(earned.n, 0, 'no points are earned');
  const balance = db
    .prepare("SELECT SUM(amount) AS total FROM loyalty_ledger WHERE customer_id = 'lp-c1'")
    .get() as { total: number };
  assertEqualOrThrow(balance.total, 500, 'the stored balance is left untouched');

  // ── Delivery partners ──
  db.prepare(`INSERT INTO partner_connections (provider, enabled, capabilities_json, status, created_at, updated_at)
    VALUES ('mock', 1, '{}', 'connected', ?, ?)`).run(ts, ts);
  assertEqualOrThrow(getConnection(db, 'mock'), null, 'a stored connection is ignored');
  let refusal: any = null;
  try {
    await connectPartner(db, 'mock', { credentials: {} });
  } catch (error) {
    refusal = error;
  }
  assertEqualOrThrow(refusal?.code, 'partners_unavailable', 'a partner cannot be connected');
  assertEqualOrThrow(
    (await quoteDelivery(db, Number(order.body.order.id))).length,
    0,
    'no partner offers delivery',
  );

  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, 'true', ?)").run(
    DELIVERY_PARTNERS_SETTING,
    ts,
  );
  assertOrThrow(getConnection(db, 'mock'), 'the switch is the only gate for partners');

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
