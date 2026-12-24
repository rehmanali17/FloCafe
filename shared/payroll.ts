/** Payroll: employees, what they earn per month, and what they are paid. Amounts in minor units. */

export const PAYROLL_PAY_TYPES = ['monthly', 'daily'] as const;
export type PayrollPayType = (typeof PAYROLL_PAY_TYPES)[number];

/** Earnings raise what is owed; payouts lower it and are recorded as expenses. */
export const PAYROLL_EARNING_KINDS = ['salary', 'wages', 'bonus', 'deduction'] as const;
export const PAYROLL_PAYOUT_KINDS = ['advance', 'payment'] as const;
export type PayrollEarningKind = (typeof PAYROLL_EARNING_KINDS)[number];
export type PayrollPayoutKind = (typeof PAYROLL_PAYOUT_KINDS)[number];
export type PayrollEntryKind = PayrollEarningKind | PayrollPayoutKind;

export const PAYROLL_PAYOUT_METHODS = ['cash', 'card', 'bank_transfer', 'other'] as const;
export type PayrollPayoutMethod = (typeof PAYROLL_PAYOUT_METHODS)[number];

/** The expense category every payroll payout is recorded under. */
export const PAYROLL_EXPENSE_CATEGORY_NAME = 'Payroll';
export const PAYROLL_MAX_DAYS_PER_ENTRY = 31;

export interface PayrollEmployee {
  id: string;
  name: string;
  phone: string | null;
  job_title: string | null;
  pay_type: PayrollPayType;
  rate_minor: number;
  currency_code: string;
  start_date: string | null;
  user_id: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PayrollEntry {
  id: string;
  employee_id: string;
  period: string;
  kind: PayrollEntryKind;
  amount_minor: number;
  days: number | null;
  rate_minor: number | null;
  note: string | null;
  method: PayrollPayoutMethod | null;
  expense_id: string | null;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  voided_at: string | null;
  void_reason: string | null;
}

/** Earned = salary + wages + bonus - deduction; paid = advances + payments; balance = earned - paid. */
export interface PayrollTotals {
  earned_minor: number;
  paid_minor: number;
  balance_minor: number;
}

export interface PayrollSummaryRow {
  employee: PayrollEmployee;
  period: PayrollTotals;
  /** Across every month up to and including the selected one; positive means still owed. */
  running: PayrollTotals;
  has_salary: boolean;
}

/** The signed effect of a live entry on what is owed. */
export function payrollEntrySign(kind: PayrollEntryKind): 1 | -1 {
  return kind === 'deduction' || kind === 'advance' || kind === 'payment' ? -1 : 1;
}

export function isPayrollPayout(kind: PayrollEntryKind): kind is PayrollPayoutKind {
  return kind === 'advance' || kind === 'payment';
}

/**
 * The day rate used when days worked are entered without one: the daily wage, or for a monthly
 * employee their monthly salary spread over the days in that month.
 */
export function defaultDayRate(
  employee: Pick<PayrollEmployee, 'pay_type' | 'rate_minor'>,
  period: string,
): number {
  if (employee.pay_type === 'daily') return employee.rate_minor;
  const [year, month] = period.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Math.round(employee.rate_minor / daysInMonth);
}
