/**
 * Online and channel orders are switched off: the POS refuses the online order type, channel
 * ordering reads as paused so every incoming source refuses new orders, and existing orders stay.
 * Suites that exercise channel orders switch the setting on through the shared test setup.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/online-orders-removed.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-online-off-'));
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
const { readChannelSettings, receiveChannelOrder } = require('../main/services/channel-orders');
const { CHANNEL_ORDERS_SETTING } = require('../main/services/online-ordering-switch');

async function main(): Promise<number> {
  resetCounters();
  console.log('Online orders removed test');
  console.log('='.repeat(50));

  const db = initTestDb();
  const owner = seedOwnerUser(db).authHeader;
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('oo-cat', 'Mains', 1)`).run();
  db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, created_at, updated_at)
    VALUES ('oo-p1', 'oo-cat', 'Biryani', 500, 1, ?, ?)`).run(now(), now());
  db.prepare('DELETE FROM settings WHERE key = ?').run(CHANNEL_ORDERS_SETTING);
  const app = createApp({ '/api/orders': orderRoutes });
  let key = 0;
  const order = (type: string, extra: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/orders')
      .set(owner)
      .set('Idempotency-Key', `online-off-${++key}`)
      .send({ type, items: [{ product_id: 'oo-p1', quantity: 1 }], ...extra });

  const online = await order('online', { online_platform: 'Foodpanda', external_order_id: 'FP-1' });
  assertEqualOrThrow(online.status, 400, 'the POS refuses a new online order');
  assertEqualOrThrow(online.body.display_code, 'online_orders_disabled', 'the refusal is named');
  assertEqualOrThrow((await order('takeaway')).status, 201, 'other order types still work');

  assertEqualOrThrow(readChannelSettings().paused, true, 'channel ordering reads as paused');
  let refusal: any = null;
  try {
    await receiveChannelOrder({
      gateway_order_id: 'web-1',
      source: 'web',
      order_type: 'takeaway',
      items: [{ product_id: 'oo-p1', quantity: 1 }],
    });
  } catch (error) {
    refusal = error;
  }
  assertOrThrow(refusal, 'an incoming channel order is refused');
  assertEqualOrThrow(refusal?.code, 'ordering_paused', 'it is refused as paused ordering');
  assertEqualOrThrow(
    (db.prepare('SELECT COUNT(*) AS n FROM channel_orders').get() as { n: number }).n,
    0,
    'nothing reaches the inbox',
  );

  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
    CHANNEL_ORDERS_SETTING,
    'true',
    now(),
  );
  assertEqualOrThrow(readChannelSettings().paused, false, 'the switch is the only gate');
  assertEqualOrThrow(
    (await order('online', { online_platform: 'Foodpanda', external_order_id: 'FP-2' })).status,
    201,
    'with the switch on, the online type is accepted again',
  );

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
