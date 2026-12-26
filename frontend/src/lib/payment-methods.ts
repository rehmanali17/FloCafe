import { Banknote, CreditCard, HandCoins } from 'lucide-react';

export const PAYMENT_METHODS = Object.freeze([
  { key: 'cash' as const, labelKey: 'pos.methodCash', icon: Banknote },
  { key: 'card' as const, labelKey: 'pos.methodCard', icon: CreditCard },
]);

/** The customer pays this part of the bill later; checkout needs a linked customer for it. */
export const PAY_LATER_METHOD = 'pay_later';

/** Tender rows on the checkout screens: the built-in methods plus Pay later. */
export const CHECKOUT_TENDERS = Object.freeze([
  ...PAYMENT_METHODS,
  { key: 'pay_later' as const, labelKey: 'pos.methodPayLater', icon: HandCoins },
]);

/** Sum of a bill's Pay later lines, in the unit bills store amounts in. */
export function payLaterAmount(bill: { payment_details?: unknown } | null | undefined): number {
  const raw = bill?.payment_details;
  const lines = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  return lines.reduce((sum: number, line) => {
    const entry = line as { method?: unknown; amount?: unknown } | null;
    const amount = Number(entry?.amount);
    return entry?.method === PAY_LATER_METHOD && amount > 0 ? sum + amount : sum;
  }, 0);
}

export interface CustomPaymentMethod {
  id: number;
  name: string;
  is_active: boolean;
  sort_order: number;
  usage_count?: number;
}
