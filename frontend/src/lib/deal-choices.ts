/**
 * Deals in the cart. A deal line keeps its slot choices as add-on-shaped rows, so line identity,
 * pricing (upgrade charges), held orders and cart display work unchanged; the order payload turns
 * them back into `deal_selections`, and a deal line never sends real add-ons.
 */
import type { Addon } from '@/lib/types';
import type { DealSelectionInput, DealSlot, DealSlotOption } from '@shared/deals';

const DEAL_CHOICE_PREFIX = 'deal:';

export function optionLabel(option: DealSlotOption): string {
  return option.variant_name
    ? `${option.product_name} (${option.variant_name})`
    : option.product_name;
}

export function dealChoiceAddon(slot: DealSlot, option: DealSlotOption, sortOrder: number): Addon {
  const label = optionLabel(option);
  return {
    id: option.id,
    addon_group_id: `${DEAL_CHOICE_PREFIX}${slot.id}`,
    name: slot.quantity > 1 ? `${slot.quantity}× ${label}` : label,
    price: option.price_delta,
    quantity: 1,
    track_inventory: false,
    stock_quantity: 0,
    low_stock_threshold: 0,
    is_active: true,
    sort_order: sortOrder,
  };
}

export function isDealChoice(addon: Pick<Addon, 'addon_group_id'>): boolean {
  return String(addon.addon_group_id ?? '').startsWith(DEAL_CHOICE_PREFIX);
}

export function dealChoiceSlotId(addon: Pick<Addon, 'addon_group_id'>): string {
  return String(addon.addon_group_id).slice(DEAL_CHOICE_PREFIX.length);
}

/** The deal line's note goes to every component, since only components reach the kitchen. */
export function dealSelectionsFromAddons(
  addons: Addon[],
  note: string | null | undefined,
): DealSelectionInput[] {
  return addons.filter(isDealChoice).map((addon) => ({
    slot_id: dealChoiceSlotId(addon),
    option_id: addon.id,
    special_instructions: note || null,
  }));
}
