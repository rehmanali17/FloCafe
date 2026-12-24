/**
 * Deals: builder validation through the product endpoints, ordering (parent + component lines,
 * prices, stock), and the guards and cascades that keep a deal together.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/deals.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-deals-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  api,
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  resetCounters,
  closeDatabase,
  now,
} = require('./helpers/test-setup');
const { MIGRATIONS } = require('../main/db');
const { orderRoutes } = require('../main/routes/orders');
const { productRoutes } = require('../main/routes/products');
const { dealRoutes } = require('../main/routes/deals');
const { foldDealComponents } = require('../shared/order-item-status');

async function main(): Promise<number> {
  resetCounters();
  console.log('Deals test');
  console.log('='.repeat(50));

  const migration = MIGRATIONS.find((entry: any) => entry.name === 'add_deals');
  assertOrThrow(migration, 'the deals migration is registered');
  assertEqualOrThrow(migration.version, 154, 'the deals migration is version 154');

  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  seedCategory(db, 'cat-deal', 'Deals');
  seedProduct(db, 'burger', 'cat-deal', 'Zinger Burger', 600, {
    track_inventory: true,
    stock_quantity: 50,
  });
  seedProduct(db, 'coke', 'cat-deal', 'Coke', 150);
  seedProduct(db, 'sprite', 'cat-deal', 'Sprite', 150);
  seedProduct(db, 'fries', 'cat-deal', 'Fries', 250);
  seedProduct(db, 'rice', 'cat-deal', 'Rice by weight', 10, {
    allow_fractional_quantity: true,
    sale_unit: 'kg',
  });
  db.prepare("UPDATE products SET requires_kitchen = 0 WHERE id IN ('coke', 'sprite')").run();
  const now_ = now();
  db.prepare(
    `INSERT INTO product_variants (id, product_id, name, price, is_active, sort_order, created_at, updated_at)
     VALUES ('fries-l', 'fries', 'Large', 300, 1, 1, ?, ?), ('fries-r', 'fries', 'Regular', 250, 1, 0, ?, ?)`,
  ).run(now_, now_, now_, now_);

  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/products': productRoutes,
    '/api/deals': dealRoutes,
  });
  const { baseUrl, server } = await startServer(app);
  const call = (pathName: string, method: string, body?: unknown) =>
    api(baseUrl, pathName, { method, body, headers: authHeader });

  try {
    const slots = [
      { name: 'Burger', options: [{ product_id: 'burger' }] },
      {
        name: 'Drink',
        options: [{ product_id: 'coke' }, { product_id: 'sprite', price_delta: 50 }],
      },
      { name: 'Fries', quantity: 2, options: [{ product_id: 'fries', variant_id: 'fries-r' }] },
    ];
    const dealBody = (extra: Record<string, unknown> = {}) => ({
      category_id: 'cat-deal',
      name: 'Lunch Deal',
      price: 900,
      product_kind: 'deal',
      requires_kitchen: true,
      deal_slots: slots,
      ...extra,
    });

    // ── Builder validation ──
    const empty = await call('/api/products', 'POST', dealBody({ deal_slots: [] }));
    assertEqualOrThrow(empty.status, 400, 'a deal needs slots');
    const weighted = await call(
      '/api/products',
      'POST',
      dealBody({ deal_slots: [{ name: 'Rice', options: [{ product_id: 'rice' }] }] }),
    );
    assertEqualOrThrow(weighted.status, 400, 'items sold by weight cannot be in a deal');
    const noSize = await call(
      '/api/products',
      'POST',
      dealBody({ deal_slots: [{ name: 'Fries', options: [{ product_id: 'fries' }] }] }),
    );
    assertEqualOrThrow(noSize.status, 400, 'a sized item needs its size in a deal');
    assertEqualOrThrow(
      Number(db.prepare("SELECT COUNT(*) AS n FROM products WHERE name = 'Lunch Deal'").get().n),
      0,
      'a refused deal leaves no product behind',
    );

    const created = await call('/api/products', 'POST', dealBody());
    assertEqualOrThrow(created.status, 201, 'a deal is created through the product endpoint');
    const dealId = created.data.product.id;
    assertEqualOrThrow(created.data.product.product_kind, 'deal', 'the product is a deal');
    assertEqualOrThrow(
      created.data.product.requires_kitchen,
      false,
      'a deal itself skips the kitchen',
    );

    const nested = await call(
      '/api/products',
      'POST',
      dealBody({
        name: 'Double Deal',
        deal_slots: [{ name: 'Deal', options: [{ product_id: dealId }] }],
      }),
    );
    assertEqualOrThrow(nested.status, 400, 'a deal cannot contain a deal');
    const kindChange = await call(`/api/products/${dealId}`, 'PUT', { product_kind: 'item' });
    assertEqualOrThrow(kindChange.status, 400, 'a deal cannot become an item');

    const definition = await call(`/api/deals/${dealId}`, 'GET');
    assertEqualOrThrow(definition.status, 200, 'the deal contents load');
    const [burgerSlot, drinkSlot, friesSlot] = definition.data.deal.slots;
    assertEqualOrThrow(drinkSlot.options.length, 2, 'the drink slot offers two choices');
    assertEqualOrThrow(friesSlot.quantity, 2, 'the slot quantity is stored');
    const sprite = drinkSlot.options.find((option: any) => option.product_id === 'sprite');
    const list = await call('/api/deals', 'GET');
    assertOrThrow(
      list.data.deals.some((deal: any) => deal.product_id === dealId),
      'the deals list includes the deal',
    );

    // ── Ordering ──
    const missingChoice = await call('/api/orders', 'POST', {
      type: 'takeaway',
      items: [{ product_id: dealId, quantity: 1 }],
    });
    assertEqualOrThrow(missingChoice.status, 400, 'a choice slot must be chosen');
    const stockBefore = Number(
      db.prepare("SELECT stock_quantity FROM products WHERE id = 'burger'").get().stock_quantity,
    );
    const order = await call('/api/orders', 'POST', {
      type: 'takeaway',
      items: [
        {
          product_id: dealId,
          quantity: 2,
          deal_selections: [
            { slot_id: drinkSlot.id, option_id: sprite.id },
            {
              slot_id: burgerSlot.id,
              option_id: burgerSlot.options[0].id,
              special_instructions: 'No mayo',
            },
          ],
        },
        { product_id: 'coke', quantity: 1 },
      ],
    });
    assertEqualOrThrow(order.status, 201, 'an order with a deal is created');
    const orderId = order.data.order.id;
    const lines = db
      .prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id')
      .all(orderId);
    const parent = lines.find((line: any) => line.product_id === dealId);
    const components = lines.filter((line: any) => line.parent_order_item_id === parent.id);
    assertEqualOrThrow(
      parent.unit_price,
      950,
      'the deal line carries the deal price plus upgrades',
    );
    assertEqualOrThrow(parent.subtotal, 1900, 'two deals are charged on the deal line');
    assertEqualOrThrow(parent.requires_kitchen, 0, 'the deal line never reaches the kitchen');
    assertEqualOrThrow(components.length, 3, 'each slot becomes a component line');
    assertOrThrow(
      components.every((line: any) => line.unit_price === 0 && line.total === 0),
      'components are unpriced',
    );
    const burgerLine = components.find((line: any) => line.product_id === 'burger');
    assertEqualOrThrow(burgerLine.quantity, 2, 'component quantity follows the deal quantity');
    assertEqualOrThrow(burgerLine.deal_slot_name, 'Burger', 'the slot name is kept on the line');
    assertEqualOrThrow(
      burgerLine.special_instructions,
      'No mayo',
      'a component keeps its kitchen note',
    );
    assertEqualOrThrow(burgerLine.requires_kitchen, 1, 'a cooked component reaches the kitchen');
    const spriteLine = components.find((line: any) => line.product_id === 'sprite');
    assertEqualOrThrow(spriteLine.requires_kitchen, 0, 'a ready-made component skips the kitchen');
    const friesLine = components.find((line: any) => line.product_id === 'fries');
    assertEqualOrThrow(friesLine.quantity, 4, 'slot quantity multiplies the deal quantity');
    assertEqualOrThrow(friesLine.variant_id, 'fries-r', 'the component keeps its size');
    assertEqualOrThrow(order.data.order.subtotal, 2050, 'the order subtotal counts the deal once');
    const stockAfter = Number(
      db.prepare("SELECT stock_quantity FROM products WHERE id = 'burger'").get().stock_quantity,
    );
    assertEqualOrThrow(stockBefore - stockAfter, 2, 'component stock is deducted');

    const folded = foldDealComponents(lines);
    const foldedDeal = folded.find((line: any) => line.id === parent.id);
    assertEqualOrThrow(folded.length, 2, 'printed bills show the deal and the extra item only');
    assertEqualOrThrow(foldedDeal.addons.length, 3, 'components print under the deal line');
    assertOrThrow(
      String(foldedDeal.addons[0].name).includes('Zinger Burger'),
      'the printed row names the component',
    );

    const added = await call(`/api/orders/${orderId}/items`, 'POST', {
      items: [
        {
          product_id: dealId,
          quantity: 1,
          deal_selections: [{ slot_id: drinkSlot.id, option_id: drinkSlot.options[0].id }],
        },
      ],
    });
    assertEqualOrThrow(added.status, 200, 'a deal can be added to an open order');
    const addedParent = db
      .prepare(
        'SELECT * FROM order_items WHERE order_id = ? AND product_id = ? ORDER BY id DESC LIMIT 1',
      )
      .get(orderId, dealId);
    assertEqualOrThrow(
      addedParent.unit_price,
      900,
      'a deal without upgrades is charged the deal price',
    );
    assertEqualOrThrow(
      Number(
        db
          .prepare('SELECT COUNT(*) AS n FROM order_items WHERE parent_order_item_id = ?')
          .get(addedParent.id).n,
      ),
      3,
      'an added deal brings its components',
    );

    // ── Guards and cascades ──
    const componentCancel = await call(
      `/api/orders/${orderId}/items/${burgerLine.id}/cancel`,
      'PATCH',
      { reason: 'x' },
    );
    assertEqualOrThrow(componentCancel.status, 409, 'a component cannot be cancelled alone');
    assertEqualOrThrow(
      componentCancel.data.code,
      'deal_component_locked',
      'the refusal names its code',
    );
    const dealEdit = await api(baseUrl, `/api/orders/${orderId}/items/${parent.id}/edit`, {
      method: 'PATCH',
      body: { quantity: 3, expected_edit_version: 0, reason: 'more' },
      headers: { ...authHeader, 'Idempotency-Key': 'deal-edit' },
    });
    assertEqualOrThrow(dealEdit.status, 409, 'a deal line cannot be edited');
    const cancel = await call(`/api/orders/${orderId}/items/${parent.id}/cancel`, 'PATCH', {
      reason: 'Changed mind',
    });
    assertEqualOrThrow(cancel.status, 200, 'the deal line is cancelled');
    const statuses = db
      .prepare('SELECT status FROM order_items WHERE parent_order_item_id = ?')
      .all(parent.id)
      .map((row: any) => row.status);
    assertOrThrow(
      statuses.every((status: string) => status === 'cancelled'),
      'its components are cancelled with it',
    );
    const stockRestored = Number(
      db.prepare("SELECT stock_quantity FROM products WHERE id = 'burger'").get().stock_quantity,
    );
    assertEqualOrThrow(
      stockRestored,
      stockAfter + 2 - 1,
      'cancelling the deal restores its component stock',
    );
    const restore = await call(`/api/orders/${orderId}/items/${parent.id}/restore`, 'PATCH', {});
    assertEqualOrThrow(restore.status, 409, 'a cancelled deal is added again, not restored');

    // ── Availability ──
    db.prepare("UPDATE products SET is_active = 0 WHERE id = 'sprite'").run();
    const unavailable = await call('/api/orders', 'POST', {
      type: 'takeaway',
      items: [
        {
          product_id: dealId,
          quantity: 1,
          deal_selections: [{ slot_id: drinkSlot.id, option_id: sprite.id }],
        },
      ],
    });
    assertEqualOrThrow(
      unavailable.status,
      400,
      'an inactive component cannot be ordered in a deal',
    );
  } finally {
    server.close();
  }

  const { passed, failed } = getResults();
  console.log(`\n${passed} passed, ${failed} failed`);
  return failed;
}

main()
  .then((failed) => {
    closeDatabase();
    Module._load = originalLoad;
    fs.rmSync(testDir, { recursive: true, force: true });
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch((error) => {
    console.error('Deals test failed:', error);
    process.exit(1);
  });
