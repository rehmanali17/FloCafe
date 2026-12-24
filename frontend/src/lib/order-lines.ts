/** Order screens list a deal as one line with its components underneath. */
import {
  foldDealComponents,
  isInactiveDisplayItem,
  isTerminalItemStatus,
} from '@shared/order-item-status';

export function splitOrderLines<
  T extends {
    id?: unknown;
    status: string;
    superseded?: unknown;
    parent_order_item_id?: unknown;
    addons?: unknown;
  },
>(items: readonly T[] | null | undefined): { activeItems: T[]; inactiveItems: T[] } {
  const lines = foldDealComponents(items ?? []);
  return {
    activeItems: lines.filter((item) => !isTerminalItemStatus(item.status)),
    inactiveItems: lines.filter(isInactiveDisplayItem),
  };
}
