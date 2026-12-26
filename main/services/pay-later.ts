/**
 * Pay later (Udhaar): a checkout tender that leaves part or all of a bill owed by the bill's
 * customer. What a customer owes is read from their bills' `pay_later` payment lines, net of
 * refunds taken back as `pay_later`; repayments are recorded here and clear the oldest bills
 * first. A cash repayment is a pay-in to the open shift's drawer, so it is not counted as a sale.
 */
import { randomUUID } from 'crypto';
import { getDatabase, getSettingValue, now } from '../db';
import { getCurrencyMinorUnitFactor, resolveTenantCurrency } from '../countries';
import { getOpenSession } from './shift-session-gate';
import { insertCashDrawerMovement } from './cash-drawer-movements';
import { currentBusinessDate } from './expenses';

type Db = ReturnType<typeof getDatabase>;

export const PAY_LATER_METHOD = 'pay_later';
const MAX_NOTE_LENGTH = 500;

export class PayLaterError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public code: string,
  ) {
    super(message);
  }
}

export interface PayLaterBill {
  bill_id: number;
  bill_number: string;
  order_id: number;
  order_number: string | null;
  taken_at: string;
  charged_minor: number;
  refunded_minor: number;
  repaid_minor: number;
  outstanding_minor: number;
  status: 'unpaid' | 'partly_repaid' | 'repaid' | 'refunded';
}

export interface PayLaterRepayment {
  id: string;
  customer_id: string;
  amount_minor: number;
  method: 'cash' | 'card' | 'custom';
  payment_method_id: number | null;
  method_name: string;
  note: string | null;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  voided_at: string | null;
  void_reason: string | null;
}

export interface PayLaterAccount {
  customer_id: string;
  charged_minor: number;
  repaid_minor: number;
  outstanding_minor: number;
  bills: PayLaterBill[];
  repayments: PayLaterRepayment[];
}

function minorFactor(): number {
  const currency = resolveTenantCurrency(
    getSettingValue('currency'),
    getSettingValue('country') || '',
  );
  return getCurrencyMinorUnitFactor(currency);
}

/** Sum of a bill's `pay_later` lines in minor units; malformed details count as none. */
export function payLaterMinorOnBill(paymentDetails: string | null, factor = minorFactor()): number {
  if (!paymentDetails) return 0;
  let lines: unknown;
  try {
    lines = JSON.parse(paymentDetails);
  } catch {
    return 0;
  }
  return (Array.isArray(lines) ? lines : [lines]).reduce((sum: number, line) => {
    const entry = line as { method?: unknown; amount?: unknown } | null;
    if (entry?.method !== PAY_LATER_METHOD) return sum;
    const amount = Number(entry.amount);
    return Number.isFinite(amount) && amount > 0 ? sum + Math.round(amount * factor) : sum;
  }, 0);
}

interface ChargeRow {
  id: number;
  bill_number: string;
  order_id: number;
  order_number: string | null;
  customer_id: string;
  taken_at: string;
  payment_details: string | null;
  refunded_minor: number;
}

function chargeRows(db: Db, customerId?: string): ChargeRow[] {
  return db
    .prepare(
      `SELECT b.id, b.bill_number, b.order_id, o.order_number, b.customer_id,
              COALESCE(b.paid_at, b.created_at) AS taken_at, b.payment_details,
              (SELECT COALESCE(SUM(r.amount_cents), 0) FROM refunds r
                WHERE r.bill_id = b.id AND r.method = '${PAY_LATER_METHOD}') AS refunded_minor
         FROM bills b LEFT JOIN orders o ON o.id = b.order_id
        WHERE b.customer_id IS NOT NULL AND b.payment_details LIKE '%"${PAY_LATER_METHOD}"%'
          ${customerId ? 'AND b.customer_id = ?' : ''}
        ORDER BY taken_at ASC, b.id ASC`,
    )
    .all(...(customerId ? [customerId] : [])) as ChargeRow[];
}

/** Spreads the repaid total over the bills, oldest first. */
function allocate(rows: ChargeRow[], repaidMinor: number, factor: number): PayLaterBill[] {
  let left = repaidMinor;
  return rows.flatMap((row) => {
    const charged = payLaterMinorOnBill(row.payment_details, factor);
    if (charged <= 0) return [];
    const refunded = Math.min(Number(row.refunded_minor) || 0, charged);
    const owed = charged - refunded;
    const repaid = Math.min(left, owed);
    left -= repaid;
    const outstanding = owed - repaid;
    return [
      {
        bill_id: row.id,
        bill_number: row.bill_number,
        order_id: row.order_id,
        order_number: row.order_number,
        taken_at: row.taken_at,
        charged_minor: charged,
        refunded_minor: refunded,
        repaid_minor: repaid,
        outstanding_minor: outstanding,
        status:
          owed === 0
            ? 'refunded'
            : outstanding === 0
              ? 'repaid'
              : repaid > 0
                ? 'partly_repaid'
                : 'unpaid',
      },
    ];
  });
}

function repaidTotals(db: Db, customerId?: string): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT customer_id, COALESCE(SUM(amount_minor), 0) AS total FROM pay_later_repayments
        WHERE voided_at IS NULL ${customerId ? 'AND customer_id = ?' : ''} GROUP BY customer_id`,
    )
    .all(...(customerId ? [customerId] : [])) as { customer_id: string; total: number }[];
  return new Map(rows.map((row) => [row.customer_id, Number(row.total)]));
}

export function getPayLaterAccount(db: Db, customerId: string): PayLaterAccount {
  const factor = minorFactor();
  const repaid = repaidTotals(db, customerId).get(customerId) ?? 0;
  const bills = allocate(chargeRows(db, customerId), repaid, factor);
  const charged = bills.reduce((sum, bill) => sum + bill.charged_minor - bill.refunded_minor, 0);
  const repayments = db
    .prepare(
      `SELECT r.id, r.customer_id, r.amount_minor, r.method, r.payment_method_id, r.method_name,
              r.note, r.created_by, u.name AS created_by_name, r.created_at, r.voided_at,
              r.void_reason
         FROM pay_later_repayments r LEFT JOIN users u ON u.id = r.created_by
        WHERE r.customer_id = ? ORDER BY r.created_at DESC, r.rowid DESC`,
    )
    .all(customerId) as PayLaterRepayment[];
  return {
    customer_id: customerId,
    charged_minor: charged,
    repaid_minor: repaid,
    outstanding_minor: Math.max(0, charged - repaid),
    bills: bills.reverse(),
    repayments,
  };
}

/** Customers who still owe, with what they owe. */
export function listPayLaterBalances(
  db: Db,
): { customer_id: string; outstanding_minor: number; unpaid_bills: number }[] {
  const factor = minorFactor();
  const repaid = repaidTotals(db);
  const byCustomer = new Map<string, ChargeRow[]>();
  for (const row of chargeRows(db)) {
    const list = byCustomer.get(row.customer_id) ?? [];
    list.push(row);
    byCustomer.set(row.customer_id, list);
  }
  return [...byCustomer.entries()].flatMap(([customerId, rows]) => {
    const bills = allocate(rows, repaid.get(customerId) ?? 0, factor);
    const outstanding = bills.reduce((sum, bill) => sum + bill.outstanding_minor, 0);
    if (outstanding <= 0) return [];
    return [
      {
        customer_id: customerId,
        outstanding_minor: outstanding,
        unpaid_bills: bills.filter((bill) => bill.outstanding_minor > 0).length,
      },
    ];
  });
}

/** What is still owed on one bill after the customer's repayments are spread oldest first. */
export function payLaterOutstandingOnBill(db: Db, billId: number | string): number {
  const bill = db
    .prepare('SELECT customer_id, payment_details FROM bills WHERE id = ?')
    .get(billId) as { customer_id: string | null; payment_details: string | null } | undefined;
  if (!bill?.customer_id || payLaterMinorOnBill(bill.payment_details) <= 0) return 0;
  const account = getPayLaterAccount(db, bill.customer_id);
  return (
    account.bills.find((entry) => String(entry.bill_id) === String(billId))?.outstanding_minor ?? 0
  );
}

/**
 * Refund rules for a bill with money still owed: a `pay_later` refund only cancels what is
 * owed, and other methods may only return what the customer actually paid.
 */
export function assertPayLaterRefund(
  db: Db,
  billId: number | string,
  method: string,
  amountMinor: number,
  refundableMinor: number,
): void {
  const owed = payLaterOutstandingOnBill(db, billId);
  if (method === PAY_LATER_METHOD) {
    if (amountMinor > owed)
      throw new PayLaterError(
        'A Pay later refund cannot be more than what is still owed on this bill',
        400,
        'pay_later_refund_exceeds_due',
      );
    return;
  }
  if (amountMinor > refundableMinor - owed)
    throw new PayLaterError(
      'Refund what is still owed as Pay later first',
      400,
      'pay_later_refund_first',
    );
}

export interface RepaymentInput {
  amount_minor?: unknown;
  method?: unknown;
  payment_method_id?: unknown;
  note?: unknown;
  request_key?: unknown;
}

function cleanNote(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_NOTE_LENGTH)
    throw new PayLaterError('note is invalid or too long', 400, 'note_invalid');
  return value.trim() || null;
}

function requireCustomer(db: Db, customerId: string): { id: string } {
  const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(customerId) as
    | { id: string }
    | undefined;
  if (!customer) throw new PayLaterError('Customer not found', 404, 'customer_not_found');
  return customer;
}

function requireDrawerSession(db: Db, actorUserId: string): number {
  const session = getOpenSession(db, actorUserId);
  if (!session)
    throw new PayLaterError(
      'No open shift: open a shift before taking cash',
      409,
      'cash_session_required',
    );
  return Number(session.id);
}

/** Records a repayment inside the caller's transaction. Replays return the first record. */
export function recordRepayment(
  db: Db,
  customerId: string,
  input: RepaymentInput,
  actorUserId: string,
): PayLaterRepayment & { replayed?: boolean } {
  requireCustomer(db, customerId);
  const requestKey =
    typeof input.request_key === 'string' && input.request_key.trim()
      ? input.request_key.trim().slice(0, 128)
      : null;
  if (requestKey) {
    const prior = db
      .prepare('SELECT id, customer_id FROM pay_later_repayments WHERE request_key = ?')
      .get(requestKey) as { id: string; customer_id: string } | undefined;
    if (prior) {
      if (prior.customer_id !== customerId)
        throw new PayLaterError(
          'request_key was used for another customer',
          409,
          'request_key_conflict',
        );
      return { ...getRepayment(db, prior.id), replayed: true };
    }
  }
  const amount = Number(input.amount_minor);
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new PayLaterError(
      'amount_minor must be a whole number above zero',
      400,
      'amount_invalid',
    );
  const outstanding = getPayLaterAccount(db, customerId).outstanding_minor;
  if (amount > outstanding)
    throw new PayLaterError(
      'Repayment is more than the customer owes',
      400,
      'repayment_exceeds_balance',
    );
  let methodName: string;
  let paymentMethodId: number | null = null;
  if (input.method === 'cash' || input.method === 'card') {
    methodName = input.method;
  } else if (input.method === 'custom') {
    const configured = db
      .prepare('SELECT id, name FROM payment_methods WHERE id = ? AND is_active = 1')
      .get(input.payment_method_id) as { id: number; name: string } | undefined;
    if (!configured)
      throw new PayLaterError('Payment method is not available', 400, 'payment_method_unavailable');
    methodName = configured.name;
    paymentMethodId = Number(configured.id);
  } else {
    throw new PayLaterError('method must be cash, card or custom', 400, 'method_invalid');
  }
  const note = cleanNote(input.note);
  let sessionId: number | null = null;
  let movementId: number | null = null;
  if (input.method === 'cash') {
    sessionId = requireDrawerSession(db, actorUserId);
    movementId = insertCashDrawerMovement(db, {
      businessDate: currentBusinessDate(),
      movementType: 'pay_in',
      amountCents: amount,
      reason: 'Pay later repayment',
      createdBy: actorUserId,
      cashSessionId: sessionId,
    });
  }
  const id = `plr_${randomUUID()}`;
  db.prepare(
    `INSERT INTO pay_later_repayments (id, customer_id, amount_minor, method, payment_method_id,
       method_name, note, cash_session_id, cash_movement_id, request_key, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    customerId,
    amount,
    input.method,
    paymentMethodId,
    methodName,
    note,
    sessionId,
    movementId,
    requestKey,
    actorUserId,
    now(),
  );
  return getRepayment(db, id);
}

export function getRepayment(db: Db, id: string): PayLaterRepayment {
  const row = db
    .prepare(
      `SELECT r.id, r.customer_id, r.amount_minor, r.method, r.payment_method_id, r.method_name,
              r.note, r.created_by, u.name AS created_by_name, r.created_at, r.voided_at,
              r.void_reason
         FROM pay_later_repayments r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = ?`,
    )
    .get(id) as PayLaterRepayment | undefined;
  if (!row) throw new PayLaterError('Repayment not found', 404, 'repayment_not_found');
  return row;
}

/** Voids a repayment; cash taken is paid back out of the open shift's drawer. */
export function voidRepayment(
  db: Db,
  id: string,
  reasonInput: unknown,
  actorUserId: string,
): PayLaterRepayment {
  const repayment = getRepayment(db, id);
  if (repayment.voided_at)
    throw new PayLaterError('This repayment is already voided', 409, 'repayment_voided');
  const reason = cleanNote(reasonInput);
  if (!reason) throw new PayLaterError('A reason is required', 400, 'reason_required');
  if (repayment.method === 'cash') {
    insertCashDrawerMovement(db, {
      businessDate: currentBusinessDate(),
      movementType: 'pay_out',
      amountCents: repayment.amount_minor,
      reason: 'Pay later repayment voided',
      createdBy: actorUserId,
      cashSessionId: requireDrawerSession(db, actorUserId),
    });
  }
  db.prepare(
    'UPDATE pay_later_repayments SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?',
  ).run(now(), actorUserId, reason, id);
  return getRepayment(db, id);
}
