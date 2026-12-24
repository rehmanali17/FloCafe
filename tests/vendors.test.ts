/**
 * Vendors: the vendor list (who, contact details, active state, spend and unpaid totals) and the
 * optional vendor link on expenses, which fills the payee from the vendor.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/vendors.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-vendors-'));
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
const { vendorRoutes } = require('../main/routes/vendors');
const { expenseRoutes } = require('../main/routes/expenses');
const { STAFF_ACTIVITY_COLUMNS } = require('../main/services/removal/people');

async function main(): Promise<number> {
  resetCounters();
  console.log('Vendors test');
  console.log('='.repeat(50));

  const migration = MIGRATIONS.find((entry: any) => entry.name === 'add_vendors');
  assertOrThrow(migration, 'the vendors migration is registered');
  assertEqualOrThrow(migration.version, 156, 'the vendors migration is version 156');
  assertOrThrow(
    STAFF_ACTIVITY_COLUMNS.some(
      ([table, column]: string[]) => table === 'vendors' && column === 'created_by',
    ),
    'adding a vendor counts as staff activity',
  );

  const db = initTestDb();
  const owner = seedOwnerUser(db).authHeader;
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
    VALUES ('ven-cashier', 'Cashier', 'vc@test.local', 'x', 'cashier', 1, ?, ?)`).run(now(), now());
  const cashier = {
    Authorization: `Bearer ${jwt.sign({ userId: 'ven-cashier', role: 'cashier' }, getJWTSecret(), { expiresIn: '1h' })}`,
  };
  const app = createApp({ '/api/vendors': vendorRoutes, '/api/expenses': expenseRoutes });
  let keyCounter = 0;
  const post = (url: string, body: unknown, headers = owner) =>
    request(app)
      .post(url)
      .set(headers)
      .set('Idempotency-Key', `vendors-test-${++keyCounter}`)
      .send(body);
  const patch = (url: string, body: unknown, headers = owner) =>
    request(app).patch(url).set(headers).send(body);
  const get = (url: string, headers = owner) => request(app).get(url).set(headers);

  // ── Access ──
  assertEqualOrThrow((await request(app).get('/api/vendors')).status, 401, 'vendors need sign-in');
  assertEqualOrThrow((await get('/api/vendors', cashier)).status, 403, 'a cashier cannot list');
  assertEqualOrThrow(
    (await post('/api/vendors', { name: 'X' }, cashier)).status,
    403,
    'a cashier cannot add a vendor',
  );

  // ── Vendor list ──
  assertEqualOrThrow((await post('/api/vendors', { phone: '1' })).status, 400, 'name is required');
  const meat = await post('/api/vendors', {
    name: '  Bilal   Meat Supply ',
    phone: '0300 1234567',
    contact_person: 'Bilal',
    address: 'Akbari Mandi, Lahore',
    tax_id: '1234567-8',
    notes: 'Delivers before 9am',
  });
  assertEqualOrThrow(meat.status, 201, 'an owner can add a vendor');
  const meatId = meat.body.vendor.id as string;
  assertEqualOrThrow(meat.body.vendor.name, 'Bilal Meat Supply', 'the name is tidied');
  assertEqualOrThrow(meat.body.vendor.tax_id, '1234567-8', 'details are stored');
  assertEqualOrThrow(meat.body.vendor.is_active, true, 'a new vendor is active');
  const duplicate = await post('/api/vendors', { name: 'bilal meat supply' });
  assertEqualOrThrow(duplicate.status, 409, 'two active vendors cannot share a name');
  assertEqualOrThrow(duplicate.body.code, 'vendor_name_taken', 'the conflict is named');
  const veg = await post('/api/vendors', { name: 'Green Valley Vegetables' });
  const vegId = veg.body.vendor.id as string;
  assertEqualOrThrow(
    (await patch(`/api/vendors/${vegId}`, { name: 'Bilal Meat Supply' })).status,
    409,
    'a rename cannot take an active name',
  );
  const tooLong = await patch(`/api/vendors/${vegId}`, { phone: 'x'.repeat(41) });
  assertEqualOrThrow(tooLong.status, 400, 'field limits are enforced');

  // ── Expenses linked to a vendor ──
  const context = await get('/api/expenses/context');
  const today = context.body.business_date as string;
  const category = await post('/api/expenses/categories', { name: 'Meat & Poultry' });
  const categoryId = category.body.category.id as string;
  const linked = await post('/api/expenses', {
    category_id: categoryId,
    description: 'Chicken 40kg',
    amount_minor: 30000,
    incurred_on: today,
    vendor_id: meatId,
    payee: 'ignored when a vendor is linked',
  });
  assertEqualOrThrow(linked.status, 201, 'an expense can link a vendor');
  assertEqualOrThrow(linked.body.expense.vendor_id, meatId, 'the expense keeps the vendor link');
  assertEqualOrThrow(linked.body.expense.payee, 'Bilal Meat Supply', 'the payee is the vendor');
  const typed = await post('/api/expenses', {
    category_id: categoryId,
    description: 'Ice from the corner shop',
    amount_minor: 500,
    incurred_on: today,
    payee: 'Corner shop',
  });
  assertEqualOrThrow(typed.body.expense.vendor_id, null, 'an expense without a vendor has none');
  assertEqualOrThrow(typed.body.expense.payee, 'Corner shop', 'a typed payee stands');
  const unknown = await post('/api/expenses', {
    category_id: categoryId,
    description: 'Ghost',
    amount_minor: 100,
    incurred_on: today,
    vendor_id: 'ven_missing',
  });
  assertEqualOrThrow(unknown.status, 400, 'an unknown vendor is refused');
  assertEqualOrThrow(unknown.body.code, 'vendor_not_found', 'the refusal is named');

  const pay = await post(`/api/expenses/${linked.body.expense.id}/payments`, {
    amount_minor: 10000,
    method: 'bank_transfer',
    currency_code: linked.body.expense.currency_code,
  });
  assertEqualOrThrow(pay.status, 201, 'part of the vendor bill is paid');
  const listed = await get('/api/vendors');
  const meatRow = listed.body.vendors.find((vendor: any) => vendor.id === meatId);
  assertEqualOrThrow(meatRow.expense_count, 1, 'the vendor counts its expenses');
  assertEqualOrThrow(meatRow.incurred_minor, 30000, 'the vendor totals what it billed');
  assertEqualOrThrow(meatRow.due_minor, 20000, 'the vendor shows what is still unpaid');

  // Renaming a vendor leaves past expenses as recorded; an edit keeps the link.
  await patch(`/api/vendors/${meatId}`, { name: 'Bilal Meats' });
  const reread = await get(`/api/expenses/${linked.body.expense.id}`);
  assertEqualOrThrow(reread.body.expense.payee, 'Bilal Meat Supply', 'past payee is kept');
  const replaced = await post(`/api/expenses/${typed.body.expense.id}/replace`, {
    category_id: categoryId,
    description: 'Ice',
    amount_minor: 500,
    incurred_on: today,
    reason: 'It came from the vegetable vendor',
    vendor_id: vegId,
  });
  assertEqualOrThrow(replaced.status, 201, 'an edit can link a vendor');
  assertEqualOrThrow(replaced.body.expense.vendor_id, vegId, 'the replacement carries the link');

  // ── Deactivating ──
  const off = await patch(`/api/vendors/${vegId}`, { is_active: false });
  assertEqualOrThrow(off.body.vendor.is_active, false, 'a vendor can be deactivated');
  assertOrThrow(
    !(await get('/api/vendors')).body.vendors.some((vendor: any) => vendor.id === vegId),
    'the list hides inactive vendors by default',
  );
  assertOrThrow(
    (await get('/api/vendors?include_inactive=true')).body.vendors.some(
      (vendor: any) => vendor.id === vegId,
    ),
    'inactive vendors can be shown',
  );
  assertEqualOrThrow(
    (await post('/api/vendors', { name: 'Green Valley Vegetables' })).status,
    201,
    'an inactive vendor frees its name',
  );
  assertEqualOrThrow(
    (await patch(`/api/vendors/${vegId}`, { is_active: 'no' })).status,
    400,
    'is_active must be a boolean',
  );
  assertEqualOrThrow(
    (await patch('/api/vendors/ven_missing', { name: 'X' })).status,
    404,
    'an unknown vendor is not found',
  );
  const audit = db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'vendor.%'")
    .get() as { n: number };
  assertOrThrow(audit.n >= 4, 'vendor changes are audited');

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
