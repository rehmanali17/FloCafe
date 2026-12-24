/**
 * Catering events (weddings, mehndi, birthdays, corporate dinners). An event is a quote that turns
 * into a booking: per-head packages, extra menu items and charges, a guest count and a date. Money
 * is taken as separate POS sales (advance, installments, final payment), so the event itself stays
 * editable while its received total and balance come from those sales.
 */

export const EVENT_STATUSES = ['inquiry', 'confirmed', 'completed', 'cancelled'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

/** `package` is priced per head, `item` is food by quantity, `charge` is a service or fee. */
export const EVENT_LINE_KINDS = ['package', 'item', 'charge'] as const;
export type EventLineKind = (typeof EVENT_LINE_KINDS)[number];

export const EVENT_PAYMENT_KINDS = ['advance', 'payment'] as const;
export type EventPaymentKind = (typeof EVENT_PAYMENT_KINDS)[number];

/** POS tenders: cash, card, or a custom method the store configured (JazzCash, bank transfer). */
export const EVENT_PAYMENT_METHODS = ['cash', 'card', 'custom'] as const;
export type EventPaymentMethod = (typeof EVENT_PAYMENT_METHODS)[number];

export const EVENT_FIELD_LIMITS = {
  title: 120,
  occasion: 60,
  contact_name: 120,
  contact_phone: 40,
  venue: 200,
  notes: 1000,
  kitchen_notes: 1000,
  line_name: 120,
  line_unit: 20,
  staff_role: 60,
  cancel_reason: 300,
  payment_note: 200,
} as const;

export const EVENT_MAX_LINES = 100;
export const EVENT_MAX_GUESTS = 100000;

/** Id of the built-in, non-kitchen product an event payment is sold as on the POS. */
export const EVENT_SALE_PRODUCT_ID = 'prod_event_payment';
/** Its category is kept inactive so the product never shows on the POS menu. */
export const EVENT_SALE_CATEGORY_ID = 'cat_event_payments';
/** Internal-invocation header that lets the events service price that one product. */
export const EVENT_SALE_HEADER = 'X-Flo-Event-Sale';

export interface EventLine {
  id: string;
  kind: EventLineKind;
  name: string;
  product_id: string | null;
  quantity: number;
  unit: string | null;
  unit_price_minor: number;
  total_minor: number;
  sort_order: number;
}

export interface EventStaffMember {
  employee_id: string;
  name: string;
  job_title: string | null;
  phone: string | null;
  role: string | null;
}

export interface EventPayment {
  id: string;
  kind: EventPaymentKind;
  method: EventPaymentMethod;
  payment_method_id: number | null;
  method_name: string;
  amount_minor: number;
  /** What the POS sale still holds after refunds on it. */
  net_minor: number;
  note: string | null;
  order_id: number;
  order_number: string | null;
  bill_id: number;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
}

export interface EventCost {
  expense_id: string;
  description: string;
  category_name: string;
  payee: string | null;
  amount_minor: number;
  paid_minor: number;
  incurred_on: string;
}

export interface EventTotals {
  subtotal_minor: number;
  discount_minor: number;
  total_minor: number;
  received_minor: number;
  balance_minor: number;
  costs_minor: number;
  profit_minor: number;
}

export interface EventSummary extends EventTotals {
  id: string;
  event_number: string;
  title: string;
  occasion: string | null;
  status: EventStatus;
  event_date: string;
  start_time: string | null;
  venue: string | null;
  guest_count: number;
  customer_id: string | null;
  contact_name: string;
  contact_phone: string | null;
  currency_code: string;
}

export interface EventRecord extends EventSummary {
  notes: string | null;
  kitchen_notes: string | null;
  cancel_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  lines: EventLine[];
  staff: EventStaffMember[];
  payments: EventPayment[];
  costs: EventCost[];
}

/** Line total in minor units: quantity may be fractional (12.5 kg), the result is whole. */
export function eventLineTotal(quantity: number, unitPriceMinor: number): number {
  return Math.round(quantity * unitPriceMinor);
}

export function eventTotals(input: {
  lines: readonly { total_minor: number }[];
  discount_minor: number;
  received_minor: number;
  costs_minor: number;
}): EventTotals {
  const subtotal = input.lines.reduce((sum, line) => sum + line.total_minor, 0);
  const discount = Math.min(Math.max(0, input.discount_minor), subtotal);
  const total = subtotal - discount;
  return {
    subtotal_minor: subtotal,
    discount_minor: discount,
    total_minor: total,
    received_minor: input.received_minor,
    balance_minor: total - input.received_minor,
    costs_minor: input.costs_minor,
    profit_minor: total - input.costs_minor,
  };
}
