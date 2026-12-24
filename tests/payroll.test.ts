/**
 * Payroll: employees, monthly salary runs, daily wages, bonuses and deductions, and payouts that
 * are recorded as paid expenses (cash through the drawer), with voids that undo the expense.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/payroll.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-payroll-'));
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
const { payrollRoutes } = require('../main/routes/payroll');
const { STAFF_ACTIVITY_COLUMNS } = require('../main/services/removal/people');

async function main(): Promise<number> {
  resetCounters();
  console.log('Payroll test');
  console.log('='.repeat(50));

  const migration = MIGRATIONS.find((entry: any) => entry.name === 'add_payroll');
  assertOrThrow(migration, 'the payroll migration is registered');
  assertEqualOrThrow(migration.version, 155, 'the payroll migration is version 155');
  const staffColumns = STAFF_ACTIVITY_COLUMNS.map(
    ([table, column]: string[]) => `${table}.${column}`,
  );
  assertOrThrow(
    staffColumns.includes('payroll_entries.created_by'),
    'payroll entries count as staff activity',
  );

  const db = initTestDb();
  const owner = seedOwnerUser(db).authHeader;
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
    VALUES ('pay-cashier', 'Cashier', 'c@test.local', 'x', 'cashier', 1, ?, ?)`).run(now(), now());
  const cashier = {
    Authorization: `Bearer ${jwt.sign({ userId: 'pay-cashier', role: 'cashier' }, getJWTSecret(), { expiresIn: '1h' })}`,
  };
  const app = createApp({ '/api/payroll': payrollRoutes });
  const post = (url: string, body: unknown, headers = owner) =>
    request(app).post(url).set(headers).send(body);
  const get = (url: string, headers = owner) => request(app).get(url).set(headers);

  // ── Access ──
  assertEqualOrThrow(
    (await request(app).get('/api/payroll/summary')).status,
    401,
    'payroll needs sign-in',
  );
  assertEqualOrThrow(
    (await get('/api/payroll/summary', cashier)).status,
    403,
    'a cashier cannot see payroll',
  );
  assertEqualOrThrow(
    (
      await post(
        '/api/payroll/employees',
        { name: 'X', pay_type: 'monthly', rate_minor: 1 },
        cashier,
      )
    ).status,
    403,
    'a cashier cannot add employees',
  );

  // ── Employees ──
  const invalid = await post('/api/payroll/employees', {
    name: 'Ali',
    pay_type: 'hourly',
    rate_minor: 1,
  });
  assertEqualOrThrow(invalid.status, 400, 'an unknown pay type is refused');
  const monthly = await post('/api/payroll/employees', {
    name: 'Ali Chef',
    job_title: 'Chef',
    pay_type: 'monthly',
    rate_minor: 3000000,
  });
  assertEqualOrThrow(monthly.status, 201, 'a monthly employee is added');
  const daily = await post('/api/payroll/employees', {
    name: 'Bilal Helper',
    pay_type: 'daily',
    rate_minor: 150000,
  });
  assertEqualOrThrow(daily.status, 201, 'a daily-wage employee is added');
  const ali = monthly.body.employee.id;
  const bilal = daily.body.employee.id;

  // ── Earnings ──
  const run = await post('/api/payroll/run', { period: '2026-11' });
  assertEqualOrThrow(run.status, 201, 'the monthly run completes');
  assertEqualOrThrow(run.body.entries.length, 1, 'only monthly employees get a salary');
  assertEqualOrThrow(run.body.entries[0].amount_minor, 3000000, 'the salary is the monthly rate');
  assertEqualOrThrow(
    (await post('/api/payroll/run', { period: '2026-11' })).body.entries.length,
    0,
    'a second run adds nothing',
  );
  const duplicate = await post(`/api/payroll/employees/${ali}/entries`, {
    kind: 'salary',
    period: '2026-11',
  });
  assertEqualOrThrow(duplicate.status, 409, 'a month has one salary');
  const wrongType = await post(`/api/payroll/employees/${bilal}/entries`, {
    kind: 'salary',
    period: '2026-11',
  });
  assertEqualOrThrow(wrongType.status, 400, 'a daily employee states the salary amount');
  assertEqualOrThrow(wrongType.body.code, 'rate_missing', 'the missing amount names its code');

  // Pay type only sets defaults: a monthly employee can be paid for days, and anyone can
  // take a stated salary.
  const flexible = await post('/api/payroll/employees', {
    name: 'Chand Waiter',
    pay_type: 'monthly',
    rate_minor: 3000000,
  });
  const chand = flexible.body.employee.id;
  const monthlyDays = await post(`/api/payroll/employees/${chand}/entries`, {
    kind: 'wages',
    period: '2026-11',
    days: 2,
  });
  assertEqualOrThrow(monthlyDays.status, 201, 'a monthly employee can be paid for days worked');
  assertEqualOrThrow(
    monthlyDays.body.entry.rate_minor,
    100000,
    'the day rate is the salary over the days in the month',
  );
  assertEqualOrThrow(monthlyDays.body.entry.amount_minor, 200000, 'days are paid at that day rate');
  const customRate = await post(`/api/payroll/employees/${chand}/entries`, {
    kind: 'wages',
    period: '2026-11',
    days: 1,
    rate_minor: 150000,
  });
  assertEqualOrThrow(
    customRate.body.entry.amount_minor,
    150000,
    'a stated day rate is used instead',
  );
  const statedSalary = await post(`/api/payroll/employees/${bilal}/entries`, {
    kind: 'salary',
    period: '2026-10',
    amount_minor: 900000,
  });
  assertEqualOrThrow(statedSalary.status, 201, 'a daily employee can take a stated salary');
  const wages = await post(`/api/payroll/employees/${bilal}/entries`, {
    kind: 'wages',
    period: '2026-11',
    days: 2.5,
  });
  assertEqualOrThrow(wages.status, 201, 'days worked are recorded');
  assertEqualOrThrow(wages.body.entry.amount_minor, 375000, 'wages are days times the daily rate');
  assertEqualOrThrow(
    (
      await post(`/api/payroll/employees/${bilal}/entries`, {
        kind: 'wages',
        period: '2026-11',
        days: 1.3,
      })
    ).status,
    400,
    'days are counted in halves',
  );
  await post(`/api/payroll/employees/${ali}/entries`, {
    kind: 'bonus',
    period: '2026-11',
    amount_minor: 200000,
    note: 'Eid',
  });
  await post(`/api/payroll/employees/${ali}/entries`, {
    kind: 'deduction',
    period: '2026-11',
    amount_minor: 50000,
    note: 'Breakage',
  });

  // ── Payouts become expenses ──
  const noMethod = await post(`/api/payroll/employees/${ali}/entries`, {
    kind: 'advance',
    period: '2026-11',
    amount_minor: 100,
  });
  assertEqualOrThrow(noMethod.status, 400, 'a payout needs a payment method');
  const advance = await post(`/api/payroll/employees/${ali}/entries`, {
    kind: 'advance',
    period: '2026-11',
    amount_minor: 500000,
    method: 'bank_transfer',
  });
  assertEqualOrThrow(advance.status, 201, 'an advance is recorded');
  const expense = db.prepare('SELECT * FROM expenses WHERE id = ?').get(advance.body.expense_id);
  assertOrThrow(expense, 'the advance creates an expense');
  assertEqualOrThrow(expense.category_name, 'Payroll', 'it is filed under Payroll');
  assertEqualOrThrow(expense.payee, 'Ali Chef', 'the employee is the payee');
  assertEqualOrThrow(expense.amount_minor, 500000, 'the expense amount is the advance');
  const paid = db
    .prepare(
      'SELECT COALESCE(SUM(amount_minor), 0) AS n FROM expense_payments WHERE expense_id = ?',
    )
    .get(expense.id).n;
  assertEqualOrThrow(Number(paid), 500000, 'the expense is recorded as paid');

  const cashNoShift = await post(`/api/payroll/employees/${bilal}/entries`, {
    kind: 'payment',
    period: '2026-11',
    amount_minor: 100000,
    method: 'cash',
  });
  assertEqualOrThrow(cashNoShift.status, 409, 'a cash payout needs an open shift');
  assertEqualOrThrow(
    Number(
      db
        .prepare('SELECT COUNT(*) AS n FROM payroll_entries WHERE employee_id = ? AND kind = ?')
        .get(bilal, 'payment').n,
    ),
    0,
    'a refused payout leaves no entry',
  );
  db.prepare(
    `INSERT INTO cash_sessions (opened_by, opened_at, opening_float_cents, status) VALUES ('owner-test-001', ?, 0, 'open')`,
  ).run(now());
  const cash = await post(`/api/payroll/employees/${bilal}/entries`, {
    kind: 'payment',
    period: '2026-11',
    amount_minor: 100000,
    method: 'cash',
  });
  assertEqualOrThrow(cash.status, 201, 'a cash payout is recorded with a shift open');
  const movement = db
    .prepare(
      'SELECT m.movement_type, m.amount_cents FROM expense_payments p JOIN cash_drawer_movements m ON m.id = p.cash_movement_id WHERE p.expense_id = ?',
    )
    .get(cash.body.expense_id);
  assertEqualOrThrow(
    movement?.movement_type,
    'pay_out',
    'cash payroll leaves the drawer as a pay-out',
  );

  // ── Totals ──
  const summary = await get('/api/payroll/summary?period=2026-11');
  const aliRow = summary.body.rows.find((row: any) => row.employee.id === ali);
  assertEqualOrThrow(aliRow.period.earned_minor, 3150000, 'earned = salary + bonus - deduction');
  assertEqualOrThrow(aliRow.period.paid_minor, 500000, 'paid counts the advance');
  assertEqualOrThrow(aliRow.period.balance_minor, 2650000, 'the balance is what is still owed');
  const bilalRow = summary.body.rows.find((row: any) => row.employee.id === bilal);
  assertEqualOrThrow(bilalRow.period.balance_minor, 275000, 'wages less the cash payment');
  const december = await get('/api/payroll/summary?period=2026-12');
  const aliDecember = december.body.rows.find((row: any) => row.employee.id === ali);
  assertEqualOrThrow(aliDecember.period.earned_minor, 0, 'a new month starts empty');
  assertEqualOrThrow(aliDecember.running.balance_minor, 2650000, 'unpaid balance carries forward');

  // ── Voids ──
  const voidNoReason = await post(
    `/api/payroll/employees/${ali}/entries/${advance.body.entry.id}/void`,
    {},
  );
  assertEqualOrThrow(voidNoReason.status, 400, 'a void needs a reason');
  const voided = await post(`/api/payroll/employees/${ali}/entries/${advance.body.entry.id}/void`, {
    reason: 'Entered twice',
  });
  assertEqualOrThrow(voided.status, 200, 'the advance is voided');
  const voidedExpense = db
    .prepare('SELECT voided_at FROM expenses WHERE id = ?')
    .get(advance.body.expense_id);
  assertOrThrow(voidedExpense.voided_at, 'its expense is voided');
  const afterVoid = (await get('/api/payroll/summary?period=2026-11')).body.rows.find(
    (row: any) => row.employee.id === ali,
  );
  assertEqualOrThrow(
    afterVoid.period.balance_minor,
    3150000,
    'the voided advance no longer counts',
  );
  assertEqualOrThrow(
    (
      await post(`/api/payroll/employees/${bilal}/entries/${advance.body.entry.id}/void`, {
        reason: 'x',
      })
    ).status,
    404,
    'an entry is voided only through its employee',
  );

  // ── Payslip and audit ──
  const payslip = await get(`/api/payroll/employees/${ali}/payslip?period=2026-11`);
  assertEqualOrThrow(payslip.status, 200, 'the payslip loads');
  assertOrThrow(
    payslip.body.entries.every((entry: any) => !entry.voided_at),
    'the payslip leaves out voided entries',
  );
  assertEqualOrThrow(
    payslip.body.totals.period.balance_minor,
    3150000,
    'the payslip carries the month totals',
  );
  const audits = db
    .prepare("SELECT action FROM audit_log WHERE action LIKE 'payroll_%'")
    .all()
    .map((row: any) => row.action);
  assertOrThrow(
    audits.includes('payroll_employee.created') && audits.includes('payroll_entry.voided'),
    'payroll changes are audited',
  );

  const deactivated = await request(app)
    .patch(`/api/payroll/employees/${bilal}`)
    .set(owner)
    .send({ is_active: false });
  assertEqualOrThrow(deactivated.body.employee.is_active, false, 'an employee can be deactivated');
  assertEqualOrThrow(
    (await get('/api/payroll/summary?period=2026-11')).body.rows.some(
      (row: any) => row.employee.id === bilal,
    ),
    false,
    'inactive employees leave the default summary',
  );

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
    console.error('Payroll test failed:', error);
    process.exit(1);
  });
