/**
 * Catering events. An event is a quote that becomes a booking: per-head packages, items by
 * quantity and charges, a guest count, a date and venue, and the staff working it. The event stays
 * editable at any time; money is taken as separate POS sales (see `event-payments.ts`), so the
 * received total and balance are read from those sales, net of refunds. Costs are the active
 * expenses linked to the event.
 */
import { randomUUID } from 'crypto';
import { getDatabase, now } from '../db';
import { getCurrencyMinorUnitFactor } from '../countries';
import {
  EVENT_FIELD_LIMITS,
  EVENT_LINE_KINDS,
  EVENT_MAX_GUESTS,
  EVENT_MAX_LINES,
  EVENT_STATUSES,
  eventLineTotal,
  eventTotals,
  type EventCost,
  type EventLine,
  type EventLineKind,
  type EventPayment,
  type EventRecord,
  type EventStaffMember,
  type EventStatus,
  type EventSummary,
} from '../../shared/events';

type Db = ReturnType<typeof getDatabase>;

export class EventError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'EventError';
  }
}

export const bad = (message: string, code = 'event_invalid') => new EventError(message, 400, code);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

type Limited = keyof typeof EVENT_FIELD_LIMITS;

export function text(value: unknown, field: Limited, required = false): string | null {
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
  const max = EVENT_FIELD_LIMITS[field];
  if (trimmed.length > max) throw bad(`${field} must be at most ${max} characters`);
  return trimmed;
}

function wholeNumber(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) {
    throw bad(`${field} must be a whole number from 0 to ${max}`);
  }
  return value as number;
}

function eventDate(value: unknown): string {
  if (typeof value !== 'string' || !DATE.test(value) || Number.isNaN(Date.parse(value))) {
    throw bad('event_date must be a date as YYYY-MM-DD');
  }
  return value;
}

function startTime(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !TIME.test(value)) throw bad('start_time must be HH:MM');
  return value;
}

function storeCurrency(db: Db): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'currency'").get() as
    | { value: string }
    | undefined;
  return (row?.value || 'USD').toUpperCase();
}

// ── Reads ───────────────────────────────────────────────────────────────────

interface EventRow {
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
  discount_minor: number;
  currency_code: string;
  notes: string | null;
  kitchen_notes: string | null;
  cancel_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

function readLines(db: Db, eventId: string): EventLine[] {
  return (
    db
      .prepare(
        `SELECT id, kind, name, product_id, quantity, unit, unit_price_minor, sort_order
         FROM event_lines WHERE event_id = ? ORDER BY sort_order, id`,
      )
      .all(eventId) as Omit<EventLine, 'total_minor'>[]
  ).map((line) => ({
    ...line,
    quantity: Number(line.quantity),
    unit_price_minor: Number(line.unit_price_minor),
    total_minor: eventLineTotal(Number(line.quantity), Number(line.unit_price_minor)),
  }));
}

function readStaff(db: Db, eventId: string): EventStaffMember[] {
  return db
    .prepare(
      `SELECT s.employee_id, e.name, e.job_title, e.phone, s.role
       FROM event_staff s JOIN payroll_employees e ON e.id = s.employee_id
       WHERE s.event_id = ? ORDER BY e.name COLLATE NOCASE`,
    )
    .all(eventId) as EventStaffMember[];
}

/** Each payment's POS sale, net of refunds on its bill, in the store's minor units. */
function readPayments(db: Db, eventId: string, currency: string): EventPayment[] {
  const factor = getCurrencyMinorUnitFactor(currency);
  const rows = db
    .prepare(
      `SELECT p.id, p.kind, p.method, p.payment_method_id, p.method_name, p.amount_minor, p.note,
         p.order_id, o.order_number, p.bill_id, p.created_by, u.name AS created_by_name,
         p.created_at, COALESCE(b.paid_amount, 0) AS bill_paid,
         COALESCE((SELECT SUM(r.amount_cents) FROM refunds r WHERE r.bill_id = p.bill_id), 0)
           AS refunded_minor
       FROM event_payments p
       LEFT JOIN orders o ON o.id = p.order_id
       LEFT JOIN bills b ON b.id = p.bill_id
       LEFT JOIN users u ON u.id = p.created_by
       WHERE p.event_id = ? ORDER BY p.created_at, p.rowid`,
    )
    .all(eventId) as (EventPayment & { bill_paid: number; refunded_minor: number })[];
  return rows.map(({ bill_paid, refunded_minor, ...payment }) => ({
    ...payment,
    amount_minor: Number(payment.amount_minor),
    net_minor: Math.max(0, Math.round(Number(bill_paid) * factor) - Number(refunded_minor)),
  }));
}

function readCosts(db: Db, eventId: string): EventCost[] {
  return (
    db
      .prepare(
        `SELECT e.id AS expense_id, e.description, e.category_name, e.payee, e.amount_minor,
           e.incurred_on,
           COALESCE((SELECT SUM(CASE WHEN p.reversal_of IS NULL THEN p.amount_minor
             ELSE -p.amount_minor END) FROM expense_payments p WHERE p.expense_id = e.id), 0)
             AS paid_minor
         FROM expenses e WHERE e.event_id = ? AND e.voided_at IS NULL
         ORDER BY e.incurred_on, e.created_at, e.rowid`,
      )
      .all(eventId) as EventCost[]
  ).map((cost) => ({
    ...cost,
    amount_minor: Number(cost.amount_minor),
    paid_minor: Number(cost.paid_minor),
  }));
}

function summarize(db: Db, row: EventRow) {
  const lines = readLines(db, row.id);
  const payments = readPayments(db, row.id, row.currency_code);
  const costs = readCosts(db, row.id);
  const totals = eventTotals({
    lines,
    discount_minor: Number(row.discount_minor),
    received_minor: payments.reduce((sum, payment) => sum + payment.net_minor, 0),
    costs_minor: costs.reduce((sum, cost) => sum + cost.amount_minor, 0),
  });
  return { lines, payments, costs, totals };
}

function summaryOf(row: EventRow, totals: ReturnType<typeof eventTotals>): EventSummary {
  return {
    id: row.id,
    event_number: row.event_number,
    title: row.title,
    occasion: row.occasion,
    status: row.status,
    event_date: row.event_date,
    start_time: row.start_time,
    venue: row.venue,
    guest_count: Number(row.guest_count),
    customer_id: row.customer_id,
    contact_name: row.contact_name,
    contact_phone: row.contact_phone,
    currency_code: row.currency_code,
    ...totals,
  };
}

function eventRow(db: Db, id: string): EventRow {
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
  if (!row) throw new EventError('Event not found', 404, 'event_not_found');
  return row;
}

export function getEvent(db: Db, id: string): EventRecord {
  const row = eventRow(db, id);
  const { lines, payments, costs, totals } = summarize(db, row);
  return {
    ...summaryOf(row, totals),
    notes: row.notes,
    kitchen_notes: row.kitchen_notes,
    cancel_reason: row.cancel_reason,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    lines,
    staff: readStaff(db, id),
    payments,
    costs,
  };
}

export interface EventListFilters {
  from?: unknown;
  to?: unknown;
  status?: unknown;
}

/** Events by date (earliest first) within an optional range and status. */
export function listEvents(db: Db, filters: EventListFilters = {}): EventSummary[] {
  const conditions: string[] = [];
  const params: string[] = [];
  if (filters.from !== undefined && filters.from !== '') {
    conditions.push('event_date >= ?');
    params.push(eventDate(filters.from));
  }
  if (filters.to !== undefined && filters.to !== '') {
    conditions.push('event_date <= ?');
    params.push(eventDate(filters.to));
  }
  if (filters.status !== undefined && filters.status !== '' && filters.status !== 'all') {
    if (!(EVENT_STATUSES as readonly unknown[]).includes(filters.status)) {
      throw bad(`status must be one of: ${EVENT_STATUSES.join(', ')}`);
    }
    conditions.push('status = ?');
    params.push(filters.status as string);
  }
  const rows = db
    .prepare(
      `SELECT * FROM events ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY event_date, COALESCE(start_time, '99:99'), event_number LIMIT 500`,
    )
    .all(...params) as EventRow[];
  return rows.map((row) => summaryOf(row, summarize(db, row).totals));
}

// ── Writes ──────────────────────────────────────────────────────────────────

export interface EventFields {
  title?: unknown;
  occasion?: unknown;
  event_date?: unknown;
  start_time?: unknown;
  venue?: unknown;
  guest_count?: unknown;
  customer_id?: unknown;
  contact_name?: unknown;
  contact_phone?: unknown;
  discount_minor?: unknown;
  notes?: unknown;
  kitchen_notes?: unknown;
  lines?: unknown;
  staff?: unknown;
}

interface ValidLine {
  kind: EventLineKind;
  name: string;
  product_id: string | null;
  quantity: number;
  unit: string | null;
  unit_price_minor: number;
}

function validateLines(db: Db, value: unknown): ValidLine[] {
  if (!Array.isArray(value)) throw bad('lines must be a list');
  if (value.length > EVENT_MAX_LINES) throw bad(`An event holds at most ${EVENT_MAX_LINES} lines`);
  const product = db.prepare('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL');
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw bad(`lines[${index}] must be an object`);
    const line = entry as Record<string, unknown>;
    if (!(EVENT_LINE_KINDS as readonly unknown[]).includes(line.kind)) {
      throw bad(`lines[${index}].kind must be one of: ${EVENT_LINE_KINDS.join(', ')}`);
    }
    const quantity = Number(line.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1_000_000) {
      throw bad(`lines[${index}].quantity must be a positive number`);
    }
    let productId: string | null = null;
    if (line.product_id !== undefined && line.product_id !== null && line.product_id !== '') {
      if (typeof line.product_id !== 'string' || !product.get(line.product_id)) {
        throw bad(`lines[${index}] names a menu item that no longer exists`, 'product_not_found');
      }
      productId = line.product_id;
    }
    return {
      kind: line.kind as EventLineKind,
      name: text(line.name, 'line_name', true) as string,
      product_id: productId,
      quantity: Math.round(quantity * 1000) / 1000,
      unit: text(line.unit, 'line_unit'),
      unit_price_minor: wholeNumber(line.unit_price_minor, `lines[${index}].unit_price_minor`),
    };
  });
}

interface ValidStaff {
  employee_id: string;
  role: string | null;
}

function validateStaff(db: Db, value: unknown): ValidStaff[] {
  if (!Array.isArray(value)) throw bad('staff must be a list');
  const employee = db.prepare('SELECT id FROM payroll_employees WHERE id = ?');
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const member = (entry ?? {}) as Record<string, unknown>;
    const id = member.employee_id;
    if (typeof id !== 'string' || !employee.get(id)) {
      throw bad(`staff[${index}] names an employee who was not found`, 'employee_not_found');
    }
    if (seen.has(id)) throw bad('An employee can be assigned once per event');
    seen.add(id);
    return { employee_id: id, role: text(member.role, 'staff_role') };
  });
}

function validateCustomer(db: Db, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !db.prepare('SELECT 1 FROM customers WHERE id = ?').get(value)) {
    throw bad('The selected customer was not found', 'customer_not_found');
  }
  return value;
}

function writeLines(db: Db, eventId: string, lines: ValidLine[]): void {
  db.prepare('DELETE FROM event_lines WHERE event_id = ?').run(eventId);
  const insert = db.prepare(
    `INSERT INTO event_lines (id, event_id, kind, name, product_id, quantity, unit, unit_price_minor,
       sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((line, index) =>
    insert.run(
      `evl_${randomUUID()}`,
      eventId,
      line.kind,
      line.name,
      line.product_id,
      line.quantity,
      line.unit,
      line.unit_price_minor,
      index,
    ),
  );
}

function writeStaff(db: Db, eventId: string, staff: ValidStaff[]): void {
  db.prepare('DELETE FROM event_staff WHERE event_id = ?').run(eventId);
  const insert = db.prepare(
    'INSERT INTO event_staff (event_id, employee_id, role) VALUES (?, ?, ?)',
  );
  for (const member of staff) insert.run(eventId, member.employee_id, member.role);
}

function nextEventNumber(db: Db): string {
  const row = db
    .prepare(
      "SELECT MAX(CAST(substr(event_number, 5) AS INTEGER)) AS n FROM events WHERE event_number LIKE 'EVT-%'",
    )
    .get() as { n: number | null };
  return `EVT-${String((row.n ?? 0) + 1).padStart(4, '0')}`;
}

export function createEvent(db: Db, input: EventFields, actorUserId: string): EventRecord {
  const id = `evt_${randomUUID()}`;
  const lines = input.lines === undefined ? [] : validateLines(db, input.lines);
  const staff = input.staff === undefined ? [] : validateStaff(db, input.staff);
  const timestamp = now();
  db.prepare(
    `INSERT INTO events (id, event_number, title, occasion, status, event_date, start_time, venue,
       guest_count, customer_id, contact_name, contact_phone, discount_minor, currency_code, notes,
       kitchen_notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'inquiry', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    nextEventNumber(db),
    text(input.title, 'title', true),
    text(input.occasion, 'occasion'),
    eventDate(input.event_date),
    startTime(input.start_time),
    text(input.venue, 'venue'),
    input.guest_count === undefined
      ? 0
      : wholeNumber(input.guest_count, 'guest_count', EVENT_MAX_GUESTS),
    validateCustomer(db, input.customer_id),
    text(input.contact_name, 'contact_name', true),
    text(input.contact_phone, 'contact_phone'),
    input.discount_minor === undefined ? 0 : wholeNumber(input.discount_minor, 'discount_minor'),
    storeCurrency(db),
    text(input.notes, 'notes'),
    text(input.kitchen_notes, 'kitchen_notes'),
    actorUserId,
    timestamp,
    timestamp,
  );
  writeLines(db, id, lines);
  writeStaff(db, id, staff);
  return getEvent(db, id);
}

/** Only the fields sent change; `lines` and `staff`, when sent, replace the whole list. */
export function updateEvent(db: Db, id: string, input: EventFields): EventRecord {
  const current = eventRow(db, id);
  if (current.status === 'cancelled') {
    throw new EventError('A cancelled event cannot be changed', 409, 'event_cancelled');
  }
  if (current.status === 'completed') {
    throw new EventError('A completed event cannot be changed', 409, 'event_completed');
  }
  const has = (key: keyof EventFields) => Object.prototype.hasOwnProperty.call(input, key);
  const lines = has('lines') ? validateLines(db, input.lines) : null;
  const staff = has('staff') ? validateStaff(db, input.staff) : null;
  db.prepare(
    `UPDATE events SET title = ?, occasion = ?, event_date = ?, start_time = ?, venue = ?,
       guest_count = ?, customer_id = ?, contact_name = ?, contact_phone = ?, discount_minor = ?,
       notes = ?, kitchen_notes = ?, updated_at = ? WHERE id = ?`,
  ).run(
    has('title') ? text(input.title, 'title', true) : current.title,
    has('occasion') ? text(input.occasion, 'occasion') : current.occasion,
    has('event_date') ? eventDate(input.event_date) : current.event_date,
    has('start_time') ? startTime(input.start_time) : current.start_time,
    has('venue') ? text(input.venue, 'venue') : current.venue,
    has('guest_count')
      ? wholeNumber(input.guest_count, 'guest_count', EVENT_MAX_GUESTS)
      : current.guest_count,
    has('customer_id') ? validateCustomer(db, input.customer_id) : current.customer_id,
    has('contact_name') ? text(input.contact_name, 'contact_name', true) : current.contact_name,
    has('contact_phone') ? text(input.contact_phone, 'contact_phone') : current.contact_phone,
    has('discount_minor')
      ? wholeNumber(input.discount_minor, 'discount_minor')
      : current.discount_minor,
    has('notes') ? text(input.notes, 'notes') : current.notes,
    has('kitchen_notes') ? text(input.kitchen_notes, 'kitchen_notes') : current.kitchen_notes,
    now(),
    id,
  );
  if (lines) writeLines(db, id, lines);
  if (staff) writeStaff(db, id, staff);
  return getEvent(db, id);
}

/**
 * Moves an event between inquiry, confirmed and completed, or cancels it with a reason. Money
 * already taken must be refunded through the POS before an event can be cancelled.
 */
export function setEventStatus(db: Db, id: string, status: unknown, reason?: unknown): EventRecord {
  if (!(EVENT_STATUSES as readonly unknown[]).includes(status)) {
    throw bad(`status must be one of: ${EVENT_STATUSES.join(', ')}`);
  }
  const current = getEvent(db, id);
  if (current.status === 'cancelled') {
    throw new EventError('A cancelled event cannot be reopened', 409, 'event_cancelled');
  }
  let cancelReason: string | null = null;
  if (status === 'cancelled') {
    cancelReason = text(reason, 'cancel_reason', true);
    if (current.received_minor > 0) {
      throw new EventError(
        'Refund the payments taken for this event before cancelling it',
        409,
        'refund_required',
      );
    }
  }
  db.prepare('UPDATE events SET status = ?, cancel_reason = ?, updated_at = ? WHERE id = ?').run(
    status,
    cancelReason,
    now(),
    id,
  );
  return getEvent(db, id);
}

/** The event an expense may be linked to; it must exist. */
export function requireEventLink(db: Db, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !db.prepare('SELECT 1 FROM events WHERE id = ?').get(value)) {
    throw bad('The selected event was not found', 'event_not_found');
  }
  return value;
}

export { eventRow };
