/**
 * Catering events: quotes with per-head packages, items and charges; staff; status; payments that
 * are each a POS sale on the built-in event product (kept off the menu and out of the kitchen);
 * and costs from linked expenses.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/events.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-events-'));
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
  assertOrThrow,
  assertEqualOrThrow,
  getResults,
  resetCounters,
  closeDatabase,
  now,
} = require('./helpers/test-setup');
const { MIGRATIONS } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { eventRoutes } = require('../main/routes/events');
const { expenseRoutes } = require('../main/routes/expenses');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { STAFF_ACTIVITY_COLUMNS } = require('../main/services/removal/people');
const { listPriceExceptions } = require('../main/services/item-price-override');
const { EVENT_SALE_PRODUCT_ID, EVENT_SALE_CATEGORY_ID } = require('../shared/events');

async function main(): Promise<number> {
  resetCounters();
  console.log('Events test');
  console.log('='.repeat(50));

  const migration = MIGRATIONS.find((entry: any) => entry.name === 'add_events');
  assertOrThrow(migration, 'the events migration is registered');
  assertEqualOrThrow(migration.version, 157, 'the events migration is version 157');
  const staffColumns = STAFF_ACTIVITY_COLUMNS.map(([t, c]: string[]) => `${t}.${c}`);
  assertOrThrow(
    staffColumns.includes('events.created_by') &&
      staffColumns.includes('event_payments.created_by'),
    'event authorship counts as staff activity',
  );

  const db = initTestDb();
  const owner = seedOwnerUser(db).authHeader;
  const addUser = (id: string, role: string) => {
    db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
      VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`).run(id, id, `${id}@test.local`, role, now(), now());
    return {
      Authorization: `Bearer ${jwt.sign({ userId: id, role }, getJWTSecret(), { expiresIn: '1h' })}`,
    };
  };
  const cashier = addUser('evt-cashier', 'cashier');
  db.prepare(`INSERT INTO payroll_employees (id, name, job_title, pay_type, rate_minor,
      currency_code, is_active, created_by, created_at, updated_at)
    SELECT 'emp-cook', 'Rashid', 'Tandoor chef', 'monthly', 45000, 'USD', 1, id, ?, ?
    FROM users WHERE role = 'owner' LIMIT 1`).run(now(), now());

  const app = createApp({
    '/api/events': eventRoutes,
    '/api/expenses': expenseRoutes,
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
  });
  let key = 0;
  const post = (url: string, body: unknown, headers = owner, idem = `events-test-${++key}`) =>
    request(app).post(url).set(headers).set('Idempotency-Key', idem).send(body);
  const patch = (url: string, body: unknown, headers = owner) =>
    request(app).patch(url).set(headers).send(body);
  const get = (url: string, headers = owner) => request(app).get(url).set(headers);

  // ── Access ──
  assertEqualOrThrow((await request(app).get('/api/events')).status, 401, 'events need sign-in');
  assertEqualOrThrow((await get('/api/events', cashier)).status, 200, 'a cashier can see events');
  assertEqualOrThrow(
    (await post('/api/events', { title: 'X' }, cashier)).status,
    403,
    'a cashier cannot book events',
  );

  // ── Quote ──
  const quote = {
    title: 'Ahmed & Sana Walima',
    occasion: 'Walima',
    event_date: '2027-02-14',
    start_time: '19:30',
    venue: 'Royal Palm Marquee, Lahore',
    guest_count: 300,
    contact_name: 'Ahmed Raza',
    contact_phone: '03001234567',
    discount_minor: 5000,
    kitchen_notes: 'Less spicy for the family table',
    lines: [
      {
        kind: 'package',
        name: 'Walima menu A (per head)',
        quantity: 300,
        unit: 'head',
        unit_price_minor: 1800,
      },
      { kind: 'item', name: 'Kheer', quantity: 2.5, unit: 'deg', unit_price_minor: 12000 },
      { kind: 'charge', name: 'Serving staff and transport', quantity: 1, unit_price_minor: 15000 },
    ],
    staff: [{ employee_id: 'emp-cook', role: 'Head of tandoor' }],
  };
  assertEqualOrThrow(
    (await post('/api/events', { ...quote, event_date: '14/02/2027' })).status,
    400,
    'dates are YYYY-MM-DD',
  );
  assertEqualOrThrow(
    (
      await post('/api/events', {
        ...quote,
        lines: [{ kind: 'meal', name: 'x', quantity: 1, unit_price_minor: 1 }],
      })
    ).status,
    400,
    'line kinds are package, item or charge',
  );
  const created = await post('/api/events', quote);
  assertEqualOrThrow(created.status, 201, 'a manager or owner can book an event');
  const event = created.body.event;
  const id = event.id as string;
  assertEqualOrThrow(event.event_number, 'EVT-0001', 'events are numbered');
  assertEqualOrThrow(event.status, 'inquiry', 'a new event starts as an inquiry');
  assertEqualOrThrow(event.subtotal_minor, 300 * 1800 + 30000 + 15000, 'lines add up, 2.5 deg too');
  assertEqualOrThrow(event.total_minor, 585000 - 5000, 'the discount comes off the total');
  assertEqualOrThrow(event.balance_minor, 580000, 'nothing is received yet');
  assertEqualOrThrow(event.staff[0].name, 'Rashid', 'staff come from payroll employees');
  assertEqualOrThrow(event.lines[1].quantity, 2.5, 'quantities may be fractional');

  const edited = await patch(`/api/events/${id}`, {
    guest_count: 320,
    lines: [{ ...quote.lines[0], quantity: 320 }, quote.lines[2]],
  });
  assertEqualOrThrow(edited.status, 200, 'the quote can change');
  assertEqualOrThrow(edited.body.event.subtotal_minor, 320 * 1800 + 15000, 'lines are replaced');
  assertEqualOrThrow(edited.body.event.title, quote.title, 'fields not sent stay');

  // ── Payments are POS sales ──
  const pay = (body: Record<string, unknown>, headers = owner, idem?: string) =>
    post(`/api/events/${id}/payments`, body, headers, idem);
  assertEqualOrThrow(
    (await pay({ amount_minor: 100000, method: 'card' }, cashier)).status,
    403,
    'a cashier cannot take event payments',
  );
  assertEqualOrThrow(
    (await pay({ amount_minor: 10_000_000, method: 'card' })).body.code,
    'amount_exceeds_balance',
    'a payment cannot exceed the balance',
  );
  const advance = await pay(
    { amount_minor: 100000, method: 'card', transaction_id: 'TXN-1', note: 'Bayana' },
    owner,
    'advance-1',
  );
  assertEqualOrThrow(advance.status, 201, 'an advance is taken');
  const afterAdvance = advance.body.event;
  assertEqualOrThrow(afterAdvance.status, 'confirmed', 'the first payment confirms the booking');
  assertEqualOrThrow(afterAdvance.received_minor, 100000, 'received comes from the POS sale');
  assertEqualOrThrow(afterAdvance.payments[0].kind, 'advance', 'the first payment is the advance');
  assertEqualOrThrow(afterAdvance.payments[0].method_name, 'Card', 'the tender is named');
  const replay = await pay({ amount_minor: 100000, method: 'card' }, owner, 'advance-1');
  assertEqualOrThrow(replay.status, 200, 'a retried request replays');
  assertEqualOrThrow(replay.body.event.payments.length, 1, 'a retry never charges twice');

  const sale = afterAdvance.payments[0];
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(sale.order_id);
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(sale.order_id);
  assertEqualOrThrow(order.type, 'takeaway', 'the sale is a takeaway order');
  assertEqualOrThrow(order.status, 'completed', 'the paid sale completes at once');
  assertEqualOrThrow(items.length, 1, 'the sale holds one line');
  assertEqualOrThrow(items[0].product_id, EVENT_SALE_PRODUCT_ID, 'sold as the event product');
  assertEqualOrThrow(Number(items[0].requires_kitchen), 0, 'the sale never reaches the kitchen');
  assertEqualOrThrow(Number(order.total), 1000, 'the sale totals the amount taken');
  const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(sale.bill_id);
  assertEqualOrThrow(bill.payment_status, 'paid', 'its bill is paid');
  const category = db
    .prepare('SELECT is_active FROM categories WHERE id = ?')
    .get(EVENT_SALE_CATEGORY_ID);
  assertEqualOrThrow(Number(category.is_active), 0, 'the event product stays off the menu');
  const exceptions = listPriceExceptions(
    db,
    '2000-01-01T00:00:00.000Z',
    '2100-01-01T00:00:00.000Z',
  );
  assertOrThrow(
    !exceptions.some((row: any) => row.order_id === sale.order_id),
    'event payments are not price exceptions',
  );
  const ownerOverride = await post(
    '/api/orders',
    {
      type: 'takeaway',
      items: [
        {
          product_id: EVENT_SALE_PRODUCT_ID,
          quantity: 1,
          price_override: { price: 5, reason: 'x' },
        },
      ],
    },
    cashier,
  );
  assertEqualOrThrow(
    ownerOverride.status,
    403,
    'only the events service may price the event product',
  );

  const second = await pay({ amount_minor: 200000, method: 'card', transaction_id: 'TXN-2' });
  assertEqualOrThrow(
    second.body.event.payments[1].kind,
    'payment',
    'later payments are installments',
  );
  assertEqualOrThrow(
    second.body.event.balance_minor,
    576000 + 15000 - 5000 - 300000,
    'balance falls',
  );

  // ── Costs and profit ──
  const costCategory = await post('/api/expenses/categories', { name: 'Catering costs' });
  const cost = await post('/api/expenses', {
    category_id: costCategory.body.category.id,
    description: 'Extra mutton for the walima',
    amount_minor: 90000,
    incurred_on: (await get('/api/expenses/context')).body.business_date,
    event_id: id,
  });
  assertEqualOrThrow(cost.status, 201, 'an expense can be linked to an event');
  assertEqualOrThrow(cost.body.expense.event_id, id, 'the expense keeps the event link');
  const withCosts = (await get(`/api/events/${id}`)).body.event;
  assertEqualOrThrow(withCosts.costs_minor, 90000, 'linked expenses are the event costs');
  assertEqualOrThrow(
    withCosts.profit_minor,
    withCosts.total_minor - 90000,
    'profit is total less costs',
  );
  const missing = await post('/api/expenses', {
    category_id: costCategory.body.category.id,
    description: 'Ghost event cost',
    amount_minor: 100,
    incurred_on: cost.body.expense.incurred_on,
    event_id: 'evt_missing',
  });
  assertEqualOrThrow(missing.status, 400, 'an unknown event is refused');
  assertEqualOrThrow(missing.body.code, 'event_not_found', 'the refusal is named');

  // ── Status ──
  assertEqualOrThrow(
    (await post(`/api/events/${id}/status`, { status: 'cancelled', reason: 'Postponed' })).body
      .code,
    'refund_required',
    'money must be refunded before cancelling',
  );
  const done = await post(`/api/events/${id}/status`, { status: 'completed' });
  assertEqualOrThrow(done.body.event.status, 'completed', 'an event can be completed');
  const locked = await patch(`/api/events/${id}`, { guest_count: 10 });
  assertEqualOrThrow(locked.status, 409, 'a completed event cannot be edited');
  assertEqualOrThrow(locked.body.code, 'event_completed', 'the lock is named');
  const balance = done.body.event.balance_minor;
  assertOrThrow(balance > 0, 'the fixture completes with money still due');
  const settled = await pay({ amount_minor: balance, method: 'card', transaction_id: 'TXN-3' });
  assertEqualOrThrow(settled.status, 201, 'the balance can still be collected after completion');
  assertEqualOrThrow(
    settled.body.event.balance_minor,
    0,
    'the completed event is then paid in full',
  );
  const other = await post('/api/events', {
    ...quote,
    title: 'Birthday',
    event_date: '2027-01-05',
    staff: [],
  });
  const otherId = other.body.event.id;
  assertEqualOrThrow(other.body.event.event_number, 'EVT-0002', 'numbers continue');
  assertEqualOrThrow(
    (await post(`/api/events/${otherId}/status`, { status: 'cancelled' })).status,
    400,
    'cancelling needs a reason',
  );
  const cancelled = await post(`/api/events/${otherId}/status`, {
    status: 'cancelled',
    reason: 'Client changed venue',
  });
  assertEqualOrThrow(cancelled.body.event.status, 'cancelled', 'an unpaid event can be cancelled');
  assertEqualOrThrow(
    (await patch(`/api/events/${otherId}`, { guest_count: 5 })).status,
    409,
    'a cancelled event is closed',
  );
  assertEqualOrThrow(
    (await post(`/api/events/${otherId}/payments`, { amount_minor: 100, method: 'card' })).body
      .code,
    'event_cancelled',
    'a cancelled event takes no payments',
  );

  // ── List ──
  const january = (await get('/api/events?from=2027-01-01&to=2027-01-31')).body.events;
  assertEqualOrThrow(january.length, 1, 'the list filters by date');
  const live = (await get('/api/events?status=completed')).body.events;
  assertEqualOrThrow(live.length, 1, 'the list filters by status');
  assertEqualOrThrow((await get('/api/events?status=maybe')).status, 400, 'statuses are checked');
  const audit = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'event.%'").get();
  assertOrThrow(audit.n >= 6, 'event changes and payments are audited');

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
