'use client';

import { HandCoins } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { payLaterAmount } from '@/lib/payment-methods';
import { getOrderBills } from '@/lib/order-payment-state';
import type { Order } from '@/lib/types';

/** Marks an order settled partly or fully as Pay later, so staff know money is still owed. */
export default function PayLaterBadge({ order }: { order: Pick<Order, 'bill' | 'bills'> }) {
  const tPos = useTranslations('pos');
  if (!getOrderBills(order).some((bill) => payLaterAmount(bill) > 0)) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-violet-100 px-2.5 py-0.5 text-xs font-medium text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">
      <HandCoins size={12} aria-hidden="true" />
      {tPos('methodPayLater')}
    </span>
  );
}
