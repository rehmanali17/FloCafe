'use client';

import type { Order } from '@/lib/types';
import DriveThroughOrderChip from './DriveThroughOrderChip';

/** Order-type specific extras shown beside the type badge: drive-through details. */
export default function OrderChannelExtras({ order }: { order: Order }) {
  return <DriveThroughOrderChip order={order} />;
}
