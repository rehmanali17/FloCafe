/**
 * Event payments. Each advance or installment is its own POS sale: a takeaway order holding one
 * line of the built-in, non-kitchen "Event payment" product priced at the amount taken, its bill,
 * and the payment on that bill. The POS routes do the work, so tax, the cash drawer, receipts,
 * loyalty and sales reports treat it like any other sale. The event links each sale so its
 * received total is read back from the bill, net of later refunds.
 */
import { randomUUID } from 'crypto';
import type { Request } from 'express';
import { getDatabase, now } from '../db';
import { getCurrencyMinorUnitFactor } from '../countries';
import { orderRoutes } from '../routes/orders';
import { billRoutes } from '../routes/bills';
import { invokeRoute, routeHandler } from './integrations/invoke';
import { EventError, bad, getEvent, text } from './events';
import {
  EVENT_PAYMENT_KINDS,
  EVENT_PAYMENT_METHODS,
  EVENT_SALE_CATEGORY_ID,
  EVENT_SALE_HEADER,
  EVENT_SALE_PRODUCT_ID,
  type EventPaymentKind,
  type EventPaymentMethod,
  type EventRecord,
} from '../../shared/events';

type Db = ReturnType<typeof getDatabase>;

/**
 * Keeps the built-in product sellable and off the menu: active, never sent to the kitchen, no
 * stock, tax included in the amount, inside a category that stays inactive. Its tax category may
 * be set by the owner; nothing else about it is meant to change.
 */
export function ensureEventSaleProduct(db: Db): void {
  const timestamp = now();
  db.prepare(
    `INSERT INTO categories (id, name, description, sort_order, is_active, created_at, updated_at)
     VALUES (?, 'Event payments', 'Built in: catering event payments. Kept off the menu.', 9999, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET is_active = 0, deleted_at = NULL`,
  ).run(EVENT_SALE_CATEGORY_ID, timestamp, timestamp);
  db.prepare(
    `INSERT INTO products (id, category_id, name, description, price, is_active, sort_order,
       track_inventory, requires_kitchen, tax_behavior, product_kind, created_at, updated_at)
     VALUES (?, ?, 'Event payment', 'Advance or payment for a catering event.', 0, 1, 9999, 0, 0,
       'inclusive', 'item', ?, ?)
     ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, is_active = 1,
       deleted_at = NULL, track_inventory = 0, requires_kitchen = 0, tax_behavior = 'inclusive',
       product_kind = 'item'`,
  ).run(EVENT_SALE_PRODUCT_ID, EVENT_SALE_CATEGORY_ID, timestamp, timestamp);
}

export interface EventPaymentInput {
  amount_minor?: unknown;
  method?: unknown;
  payment_method_id?: unknown;
  transaction_id?: unknown;
  kind?: unknown;
  note?: unknown;
}

interface Tender {
  method: EventPaymentMethod;
  paymentMethodId: number | null;
  methodName: string;
}

function resolveTender(db: Db, input: EventPaymentInput): Tender {
  if (!(EVENT_PAYMENT_METHODS as readonly unknown[]).includes(input.method)) {
    throw bad(`method must be one of: ${EVENT_PAYMENT_METHODS.join(', ')}`);
  }
  if (input.method === 'cash') return { method: 'cash', paymentMethodId: null, methodName: 'Cash' };
  if (input.method === 'card') return { method: 'card', paymentMethodId: null, methodName: 'Card' };
  const row = Number.isSafeInteger(input.payment_method_id)
    ? (db
        .prepare('SELECT id, name FROM payment_methods WHERE id = ? AND is_active = 1')
        .get(input.payment_method_id) as { id: number; name: string } | undefined)
    : undefined;
  if (!row) throw bad('Choose an active payment method', 'payment_method_not_found');
  return { method: 'custom', paymentMethodId: Number(row.id), methodName: row.name };
}

type Step = {
  status: number;
  body?: {
    error?: string;
    message?: string;
    order?: { id?: number };
    bill?: { id?: number; total?: number };
  };
};

function refusal(step: Step, fallback: string): EventError {
  const message = String(step.body?.error || step.body?.message || fallback);
  return new EventError(message, step.status >= 500 ? 502 : 409, 'pos_refused');
}

/**
 * Takes one payment for an event. The request key makes a retry resume the same sale instead of
 * charging twice; a payment the POS refuses cancels the order it had just opened.
 */
export async function takeEventPayment(
  req: Request,
  eventId: string,
  input: EventPaymentInput,
  actorUserId: string,
  requestKey: string | null,
): Promise<{ event: EventRecord; replayed: boolean }> {
  const db = getDatabase();
  const key = requestKey || randomUUID();
  const existing = db
    .prepare('SELECT event_id FROM event_payments WHERE request_key = ?')
    .get(key) as { event_id: string } | undefined;
  if (existing) {
    if (existing.event_id !== eventId) {
      throw new EventError('This request key was used for another event', 409, 'key_reused');
    }
    return { event: getEvent(db, eventId), replayed: true };
  }

  const event = getEvent(db, eventId);
  if (event.status === 'cancelled') {
    throw new EventError('A cancelled event cannot take payments', 409, 'event_cancelled');
  }
  const amountMinor = input.amount_minor;
  if (!Number.isSafeInteger(amountMinor) || (amountMinor as number) <= 0) {
    throw bad('amount_minor must be a positive whole number of minor units');
  }
  if ((amountMinor as number) > event.balance_minor) {
    throw new EventError(
      'The amount is more than the balance still due for this event',
      409,
      'amount_exceeds_balance',
    );
  }
  const kind: EventPaymentKind =
    input.kind === undefined
      ? event.received_minor > 0
        ? 'payment'
        : 'advance'
      : (EVENT_PAYMENT_KINDS as readonly unknown[]).includes(input.kind)
        ? (input.kind as EventPaymentKind)
        : (() => {
            throw bad(`kind must be one of: ${EVENT_PAYMENT_KINDS.join(', ')}`);
          })();
  const tender = resolveTender(db, input);
  const transactionId =
    typeof input.transaction_id === 'string' && input.transaction_id.trim()
      ? input.transaction_id.trim().slice(0, 100)
      : undefined;
  const note = text(input.note, 'payment_note');
  const factor = getCurrencyMinorUnitFactor(event.currency_code);
  const amount = (amountMinor as number) / factor;
  const label = `${event.event_number} · ${event.title}`.slice(0, 200);
  const customer =
    event.customer_id &&
    db.prepare('SELECT 1 FROM customers WHERE id = ? AND is_active = 1').get(event.customer_id)
      ? event.customer_id
      : null;

  ensureEventSaleProduct(db);
  const order: Step = await invokeRoute(routeHandler(orderRoutes, 'post', '/'), req, {
    method: 'post',
    path: '/',
    body: {
      type: 'takeaway',
      customer_id: customer,
      special_instructions: label,
      items: [
        {
          product_id: EVENT_SALE_PRODUCT_ID,
          quantity: 1,
          price_override: { price: amount, reason: `${event.event_number} ${kind}` },
          special_instructions: kind === 'advance' ? `${label} (advance)` : label,
        },
      ],
    },
    headers: { 'Idempotency-Key': `event-sale:${key}`, [EVENT_SALE_HEADER]: EVENT_SALE_PRODUCT_ID },
    userId: actorUserId,
  });
  if (order.status >= 400) throw refusal(order, 'The POS could not open the sale');
  const orderId = Number(order.body?.order?.id);

  const cancelOrder = async (reason: string) => {
    await invokeRoute(routeHandler(orderRoutes, 'patch', '/:id/status'), req, {
      method: 'patch',
      path: `/${orderId}/status`,
      params: { id: String(orderId) },
      body: { status: 'cancelled', reason },
      userId: actorUserId,
    }).catch(() => undefined);
  };

  const bill: Step = await invokeRoute(routeHandler(billRoutes, 'post', '/generate'), req, {
    method: 'post',
    path: '/generate',
    body: { order_id: orderId },
    userId: actorUserId,
  });
  const billId = Number(bill.body?.bill?.id);
  const billTotalMinor = Math.round(Number(bill.body?.bill?.total) * factor);
  if (bill.status >= 400 || !billId) {
    await cancelOrder('Event payment could not be billed');
    throw refusal(bill, 'The POS could not create the bill');
  }
  if (billTotalMinor !== amountMinor) {
    await cancelOrder('Event payment total did not match the amount');
    throw new EventError(
      'The POS total differs from the amount; check the Event payment product has no extra charges',
      409,
      'amount_mismatch',
    );
  }

  const payment: Step = await invokeRoute(routeHandler(billRoutes, 'post', '/:id/payment'), req, {
    method: 'post',
    path: `/${billId}/payment`,
    params: { id: String(billId) },
    body: {
      method: tender.method,
      amount: Number(bill.body?.bill?.total),
      ...(tender.paymentMethodId === null ? {} : { payment_method_id: tender.paymentMethodId }),
      ...(transactionId ? { transaction_id: transactionId } : {}),
    },
    headers: { 'Idempotency-Key': `event-pay:${key}` },
    userId: actorUserId,
  });
  if (payment.status >= 400) {
    await cancelOrder('Event payment was refused');
    throw refusal(payment, 'The POS refused the payment');
  }

  db.prepare(
    `INSERT INTO event_payments (id, event_id, kind, method, payment_method_id, method_name,
       amount_minor, note, request_key, order_id, bill_id, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `evp_${randomUUID()}`,
    eventId,
    kind,
    tender.method,
    tender.paymentMethodId,
    tender.methodName,
    amountMinor,
    note,
    key,
    orderId,
    billId,
    actorUserId,
    now(),
  );
  if (event.status === 'inquiry') {
    db.prepare("UPDATE events SET status = 'confirmed', updated_at = ? WHERE id = ?").run(
      now(),
      eventId,
    );
  }
  return { event: getEvent(db, eventId), replayed: false };
}
