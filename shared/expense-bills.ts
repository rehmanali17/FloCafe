/** Limits and wire shapes for bills (receipts, invoices) attached to expenses. */

export const EXPENSE_BILL_MAX_BYTES = 5 * 1024 * 1024;
export const EXPENSE_BILL_MAX_PER_EXPENSE = 5;
export const EXPENSE_BILL_NAME_MAX_LENGTH = 120;
export const EXPENSE_BILL_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;
export const EXPENSE_BILL_FILTERS = ['with', 'without'] as const;

export type ExpenseBillMimeType = (typeof EXPENSE_BILL_MIME_TYPES)[number];
export type ExpenseBillFilter = (typeof EXPENSE_BILL_FILTERS)[number];

export interface ExpenseBill {
  id: string;
  expense_id: string;
  file_name: string;
  mime_type: ExpenseBillMimeType;
  size_bytes: number;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
}

/** A cash expense payment or reversal that moved money in one shift's drawer. */
export interface ShiftExpenseBillRow {
  payment_id: string;
  expense_id: string;
  description: string;
  payee: string | null;
  category_name: string;
  amount_minor: number;
  currency_code: string;
  is_reversal: boolean;
  created_at: string;
  bill_count: number;
}

export const SHIFT_EXPENSE_BILL_ROW_LIMIT = 200;
