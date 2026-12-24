/**
 * Payroll. Employees earn salary (monthly) or wages (days worked × daily rate), adjusted by bonuses
 * and deductions; they are paid through advances and payments. Every payout is also recorded as a
 * paid expense in the Payroll category, in the same transaction, so restaurant expenses include
 * payroll exactly when money leaves and are never counted twice.
 */
import { randomUUID } from 'crypto';
import { getDatabase, now } from '../db';
import {
  ExpenseServiceError,
  createExpense,
  createExpenseCategory,
  currentBusinessDate,
  getExpenseContext,
  recordExpensePayment,
  reverseExpensePayment,
  voidExpense,
} from './expenses';
import {
  PAYROLL_EXPENSE_CATEGORY_NAME,
  PAYROLL_MAX_DAYS_PER_ENTRY,
  PAYROLL_PAYOUT_METHODS,
  PAYROLL_PAY_TYPES,
  defaultDayRate,
  isPayrollPayout,
  payrollEntrySign,
  type PayrollEmployee,
  type PayrollEntry,
  type PayrollEntryKind,
  type PayrollPayType,
  type PayrollPayoutMethod,
  type PayrollSummaryRow,
  type PayrollTotals,
} from '../../shared/payroll';

type Db = ReturnType<typeof getDatabase>;

export class PayrollError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'PayrollError';
  }
}

const bad = (message: string, code = 'payroll_invalid') => new PayrollError(message, 400, code);
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function text(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw bad(`${field} must be text`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw bad(`${field} is required`);
    return null;
  }
  if (trimmed.length > max) throw bad(`${field} must be at most ${max} characters`);
  return trimmed;
}

function minorAmount(value: unknown, field: string, allowZero = false): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (!allowZero && value === 0)) {
    throw bad(
      `${field} must be a ${allowZero ? 'non-negative' : 'positive'} whole number of minor units`,
    );
  }
  return value as number;
}

export function requirePeriod(value: unknown): string {
  if (typeof value !== 'string' || !PERIOD.test(value)) {
    throw bad('period must be a month as YYYY-MM', 'period_invalid');
  }
  return value;
}

export function currentPeriod(): string {
  return currentBusinessDate().slice(0, 7);
}

// ── Employees ───────────────────────────────────────────────────────────────

interface EmployeeRow extends Omit<PayrollEmployee, 'is_active'> {
  is_active: number;
}

function projectEmployee(row: EmployeeRow): PayrollEmployee {
  return { ...row, rate_minor: Number(row.rate_minor), is_active: Number(row.is_active) === 1 };
}

export function getEmployee(db: Db, id: string): PayrollEmployee {
  const row = db.prepare('SELECT * FROM payroll_employees WHERE id = ?').get(id) as
    | EmployeeRow
    | undefined;
  if (!row) throw new PayrollError('Employee not found', 404, 'employee_not_found');
  return projectEmployee(row);
}

export function listEmployees(db: Db, includeInactive = false): PayrollEmployee[] {
  return (
    db
      .prepare(
        `SELECT * FROM payroll_employees ${includeInactive ? '' : 'WHERE is_active = 1'} ORDER BY is_active DESC, name COLLATE NOCASE, id`,
      )
      .all() as EmployeeRow[]
  ).map(projectEmployee);
}

interface EmployeeFields {
  name?: unknown;
  phone?: unknown;
  job_title?: unknown;
  pay_type?: unknown;
  rate_minor?: unknown;
  start_date?: unknown;
  user_id?: unknown;
  notes?: unknown;
  is_active?: unknown;
}

function validateUserLink(db: Db, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !db.prepare('SELECT 1 FROM users WHERE id = ?').get(value)) {
    throw bad('The linked staff account was not found', 'user_not_found');
  }
  return value;
}

function validateStartDate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE.test(value)) throw bad('start_date must be YYYY-MM-DD');
  return value;
}

function validatePayType(value: unknown): PayrollPayType {
  if (!(PAYROLL_PAY_TYPES as readonly unknown[]).includes(value)) {
    throw bad(`pay_type must be one of: ${PAYROLL_PAY_TYPES.join(', ')}`);
  }
  return value as PayrollPayType;
}

export function createEmployee(
  db: Db,
  input: EmployeeFields,
  actorUserId: string,
): PayrollEmployee {
  const id = `emp_${randomUUID()}`;
  const timestamp = now();
  db.prepare(`
    INSERT INTO payroll_employees (id, name, phone, job_title, pay_type, rate_minor, currency_code,
      start_date, user_id, notes, is_active, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    id,
    text(input.name, 'name', 120, true),
    text(input.phone, 'phone', 40),
    text(input.job_title, 'job_title', 80),
    validatePayType(input.pay_type),
    minorAmount(input.rate_minor, 'rate_minor', true),
    getExpenseContext(db, actorUserId).currency_code,
    validateStartDate(input.start_date),
    validateUserLink(db, input.user_id),
    text(input.notes, 'notes', 500),
    actorUserId,
    timestamp,
    timestamp,
  );
  return getEmployee(db, id);
}

/** Rate changes apply to salary and wages entered from now on; past entries keep their amounts. */
export function updateEmployee(db: Db, id: string, input: EmployeeFields): PayrollEmployee {
  const current = getEmployee(db, id);
  const has = (key: keyof EmployeeFields) => Object.prototype.hasOwnProperty.call(input, key);
  if (has('is_active') && typeof input.is_active !== 'boolean')
    throw bad('is_active must be true or false');
  db.prepare(`
    UPDATE payroll_employees SET name = ?, phone = ?, job_title = ?, pay_type = ?, rate_minor = ?,
      start_date = ?, user_id = ?, notes = ?, is_active = ?, updated_at = ?
    WHERE id = ?
  `).run(
    has('name') ? text(input.name, 'name', 120, true) : current.name,
    has('phone') ? text(input.phone, 'phone', 40) : current.phone,
    has('job_title') ? text(input.job_title, 'job_title', 80) : current.job_title,
    has('pay_type') ? validatePayType(input.pay_type) : current.pay_type,
    has('rate_minor') ? minorAmount(input.rate_minor, 'rate_minor', true) : current.rate_minor,
    has('start_date') ? validateStartDate(input.start_date) : current.start_date,
    has('user_id') ? validateUserLink(db, input.user_id) : current.user_id,
    has('notes') ? text(input.notes, 'notes', 500) : current.notes,
    (has('is_active') ? input.is_active : current.is_active) ? 1 : 0,
    now(),
    id,
  );
  return getEmployee(db, id);
}

// ── Entries ─────────────────────────────────────────────────────────────────

const ENTRY_PROJECTION = `
  e.id, e.employee_id, e.period, e.kind, e.amount_minor, e.days, e.rate_minor, e.note, e.method,
  e.expense_id, e.created_by, u.name AS created_by_name, e.created_at, e.voided_at, e.void_reason
`;

function getEntry(db: Db, id: string): PayrollEntry {
  const row = db
    .prepare(
      `SELECT ${ENTRY_PROJECTION} FROM payroll_entries e LEFT JOIN users u ON u.id = e.created_by WHERE e.id = ?`,
    )
    .get(id) as PayrollEntry | undefined;
  if (!row) throw new PayrollError('Payroll entry not found', 404, 'entry_not_found');
  return row;
}

export function listEntries(db: Db, employeeId: string, period?: string): PayrollEntry[] {
  getEmployee(db, employeeId);
  return db
    .prepare(`
      SELECT ${ENTRY_PROJECTION} FROM payroll_entries e LEFT JOIN users u ON u.id = e.created_by
      WHERE e.employee_id = ? ${period ? 'AND e.period = ?' : ''}
      ORDER BY e.period DESC, e.created_at DESC, e.id DESC
    `)
    .all(...(period ? [employeeId, period] : [employeeId])) as PayrollEntry[];
}

function payrollCategoryId(db: Db, actorUserId: string): string {
  const existing = db
    .prepare('SELECT id, is_active FROM expense_categories WHERE name_key = ?')
    .get(PAYROLL_EXPENSE_CATEGORY_NAME.toLowerCase()) as
    | { id: string; is_active: number }
    | undefined;
  if (existing) {
    if (Number(existing.is_active) !== 1) {
      db.prepare(
        'UPDATE expense_categories SET is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?',
      ).run(actorUserId, now(), existing.id);
    }
    return existing.id;
  }
  return createExpenseCategory(db, { name: PAYROLL_EXPENSE_CATEGORY_NAME, actorUserId }).body
    .category.id;
}

export interface EntryInput {
  kind?: unknown;
  period?: unknown;
  amount_minor?: unknown;
  days?: unknown;
  rate_minor?: unknown;
  note?: unknown;
  method?: unknown;
  reference?: unknown;
}

export interface EntryOutcome {
  entry: PayrollEntry;
  expense_id: string | null;
}

/**
 * Records one entry. Wages are days × the employee's daily rate; a payout also creates a paid
 * expense (cash comes out of the open shift's drawer, like any cash expense payment).
 */
export function addEntry(
  db: Db,
  employeeId: string,
  input: EntryInput,
  actorUserId: string,
): EntryOutcome {
  const employee = getEmployee(db, employeeId);
  const kind = input.kind as PayrollEntryKind;
  if (!['salary', 'wages', 'bonus', 'deduction', 'advance', 'payment'].includes(kind)) {
    throw bad('kind must be salary, wages, bonus, deduction, advance or payment');
  }
  const period = requirePeriod(input.period);
  const note = text(input.note, 'note', 300);
  let amount: number;
  let days: number | null = null;
  let rate: number | null = null;
  if (kind === 'salary') {
    // A monthly employee defaults to their monthly rate; anyone else states the amount.
    amount =
      input.amount_minor === undefined || input.amount_minor === null
        ? employee.pay_type === 'monthly'
          ? employee.rate_minor
          : 0
        : minorAmount(input.amount_minor, 'amount_minor');
    if (amount <= 0) throw bad('Enter the salary amount', 'rate_missing');
  } else if (kind === 'wages') {
    const value = input.days;
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value <= 0 ||
      value > PAYROLL_MAX_DAYS_PER_ENTRY ||
      Math.round(value * 2) !== value * 2
    ) {
      throw bad(`days must be from 0.5 to ${PAYROLL_MAX_DAYS_PER_ENTRY} in half days`);
    }
    const dayRate =
      input.rate_minor === undefined || input.rate_minor === null
        ? defaultDayRate(employee, period)
        : minorAmount(input.rate_minor, 'rate_minor');
    if (dayRate <= 0) throw bad('Enter a day rate for these days', 'rate_missing');
    days = value;
    rate = dayRate;
    amount = Math.round(value * dayRate);
  } else {
    amount = minorAmount(input.amount_minor, 'amount_minor');
  }

  let method: PayrollPayoutMethod | null = null;
  if (isPayrollPayout(kind)) {
    if (!(PAYROLL_PAYOUT_METHODS as readonly unknown[]).includes(input.method)) {
      throw bad(`method must be one of: ${PAYROLL_PAYOUT_METHODS.join(', ')}`);
    }
    method = input.method as PayrollPayoutMethod;
  } else if (input.method !== undefined && input.method !== null) {
    throw bad('Only advances and payments take a payment method');
  }

  const id = `pay_${randomUUID()}`;
  let expenseId: string | null = null;
  if (method) {
    const label = kind === 'advance' ? 'Salary advance' : 'Salary payment';
    const expense = createExpense(db, {
      category_id: payrollCategoryId(db, actorUserId),
      description: `${label}: ${employee.name} (${period})`,
      payee: employee.name,
      notes: note,
      amount_minor: amount,
      incurred_on: currentBusinessDate(),
      actorUserId,
      idempotencyKey: `${id}:expense`,
    });
    expenseId = expense.body.expense.id;
    recordExpensePayment(db, expenseId, {
      amount_minor: amount,
      method,
      reference: text(input.reference, 'reference', 200),
      actorUserId,
      idempotencyKey: `${id}:payment`,
    });
  }
  try {
    db.prepare(`
      INSERT INTO payroll_entries (id, employee_id, period, kind, amount_minor, days, rate_minor, note,
        method, expense_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      employeeId,
      period,
      kind,
      amount,
      days,
      rate,
      note,
      method,
      expenseId,
      actorUserId,
      now(),
    );
  } catch (error) {
    if (
      String((error as Error)?.message).includes('idx_payroll_entries_one_salary') ||
      String((error as Error)?.message).includes('UNIQUE')
    ) {
      throw new PayrollError('This month already has a salary entry', 409, 'salary_exists');
    }
    throw error;
  }
  return { entry: getEntry(db, id), expense_id: expenseId };
}

/** Voids an entry; a payout's expense payment is reversed and the expense voided with it. */
export function voidEntry(
  db: Db,
  entryId: string,
  reasonRaw: unknown,
  actorUserId: string,
): PayrollEntry {
  const entry = getEntry(db, entryId);
  if (entry.voided_at) throw new PayrollError('This entry is already voided', 409, 'entry_voided');
  const reason = text(reasonRaw, 'reason', 300, true) as string;
  if (entry.expense_id) {
    const payment = db
      .prepare(`
        SELECT id FROM expense_payments p WHERE p.expense_id = ? AND p.reversal_of IS NULL
          AND NOT EXISTS (SELECT 1 FROM expense_payments r WHERE r.reversal_of = p.id)
      `)
      .get(entry.expense_id) as { id: string } | undefined;
    if (payment) {
      reverseExpensePayment(db, entry.expense_id, payment.id, {
        reason,
        actorUserId,
        idempotencyKey: `${entry.id}:reverse`,
      });
    }
    voidExpense(db, entry.expense_id, { reason, actorUserId, idempotencyKey: `${entry.id}:void` });
  }
  db.prepare(
    'UPDATE payroll_entries SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?',
  ).run(now(), actorUserId, reason, entryId);
  return getEntry(db, entryId);
}

export function entryForEmployee(db: Db, employeeId: string, entryId: string): PayrollEntry {
  const entry = getEntry(db, entryId);
  if (entry.employee_id !== employeeId)
    throw new PayrollError('Payroll entry not found', 404, 'entry_not_found');
  return entry;
}

/** Adds this month's salary for every active monthly employee who does not have one yet. */
export function runMonthlySalaries(
  db: Db,
  periodRaw: unknown,
  actorUserId: string,
): PayrollEntry[] {
  const period = requirePeriod(periodRaw);
  const due = db
    .prepare(`
      SELECT id FROM payroll_employees e
      WHERE e.is_active = 1 AND e.pay_type = 'monthly' AND e.rate_minor > 0
        AND NOT EXISTS (SELECT 1 FROM payroll_entries p WHERE p.employee_id = e.id AND p.period = ?
          AND p.kind = 'salary' AND p.voided_at IS NULL)
    `)
    .all(period) as { id: string }[];
  return due.map((row) => addEntry(db, row.id, { kind: 'salary', period }, actorUserId).entry);
}

// ── Totals ──────────────────────────────────────────────────────────────────

function totalsFrom(rows: { kind: PayrollEntryKind; total: number }[]): PayrollTotals {
  let earned = 0;
  let paid = 0;
  for (const row of rows) {
    const amount = Number(row.total);
    if (row.kind === 'advance' || row.kind === 'payment') paid += amount;
    else earned += payrollEntrySign(row.kind) * amount;
  }
  return { earned_minor: earned, paid_minor: paid, balance_minor: earned - paid };
}

export function employeeTotals(
  db: Db,
  employeeId: string,
  period: string,
): { period: PayrollTotals; running: PayrollTotals } {
  const sums = (condition: string) =>
    totalsFrom(
      db
        .prepare(`
          SELECT kind, SUM(amount_minor) AS total FROM payroll_entries
          WHERE employee_id = ? AND voided_at IS NULL AND ${condition} GROUP BY kind
        `)
        .all(employeeId, period) as { kind: PayrollEntryKind; total: number }[],
    );
  return { period: sums('period = ?'), running: sums('period <= ?') };
}

export function payrollSummary(
  db: Db,
  periodRaw: unknown,
  includeInactive = false,
): PayrollSummaryRow[] {
  const period = requirePeriod(periodRaw);
  const salaryStmt = db.prepare(
    "SELECT 1 FROM payroll_entries WHERE employee_id = ? AND period = ? AND kind = 'salary' AND voided_at IS NULL",
  );
  return listEmployees(db, includeInactive).map((employee) => ({
    employee,
    ...employeeTotals(db, employee.id, period),
    has_salary: Boolean(salaryStmt.get(employee.id, period)),
  }));
}

export { ExpenseServiceError };
