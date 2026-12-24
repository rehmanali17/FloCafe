/** Deals: a product sold at one price whose contents are slots of component products. */

export const DEAL_MAX_SLOTS = 10;
export const DEAL_MAX_OPTIONS_PER_SLOT = 30;
export const DEAL_MAX_SLOT_QUANTITY = 20;
export const DEAL_SLOT_NAME_MAX_LENGTH = 60;

export type ProductKind = 'item' | 'deal';

/** One component a slot offers; a slot with a single option is a fixed item. */
export interface DealSlotOption {
  id: string;
  product_id: string;
  variant_id: string | null;
  /** Extra charge per deal for choosing this option, in major currency units. */
  price_delta: number;
  product_name: string;
  variant_name: string | null;
  /** False when the component product or variant is inactive or deleted. */
  is_available: boolean;
}

export interface DealSlot {
  id: string;
  name: string;
  quantity: number;
  options: DealSlotOption[];
}

export interface DealDefinition {
  product_id: string;
  slots: DealSlot[];
}

/** What the deal builder sends to save a deal's contents. */
export interface DealSlotInput {
  name: string;
  quantity?: number;
  options: { product_id: string; variant_id?: string | null; price_delta?: number }[];
}

/** One choice an order makes for a deal slot. Single-option slots may be omitted. */
export interface DealSelectionInput {
  slot_id: string;
  option_id: string;
  special_instructions?: string | null;
}
