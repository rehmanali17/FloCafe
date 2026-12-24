/**
 * Deals. A deal is a product of kind `deal`; its contents are slots, each offering one or more
 * component products. An ordered deal becomes one priced parent line plus a zero-price child line
 * per slot, so components keep their own kitchen routing, KDS status and stock deduction while the
 * deal price and its tax stay on the parent.
 */
import { randomUUID } from 'crypto';
import type { getDatabase } from '../db';
import {
  DEAL_MAX_OPTIONS_PER_SLOT,
  DEAL_MAX_SLOT_QUANTITY,
  DEAL_MAX_SLOTS,
  DEAL_SLOT_NAME_MAX_LENGTH,
  type DealDefinition,
  type DealSelectionInput,
  type DealSlot,
} from '../../shared/deals';

type Db = ReturnType<typeof getDatabase>;

export class DealError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'DealError';
  }
}

const badRequest = (message: string, code = 'deal_invalid') => new DealError(message, 400, code);

interface NormalizedSlot {
  name: string;
  quantity: number;
  options: { product_id: string; variant_id: string | null; price_delta: number }[];
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Checks a deal builder payload against the catalog; returns the slots to store. */
export function normalizeDealSlots(
  db: Db,
  dealProductId: string | null,
  raw: unknown,
): NormalizedSlot[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw badRequest('A deal needs at least one slot', 'deal_empty');
  }
  if (raw.length > DEAL_MAX_SLOTS) {
    throw badRequest(`A deal can have at most ${DEAL_MAX_SLOTS} slots`);
  }
  const productStmt = db.prepare(
    'SELECT id, name, product_kind, allow_fractional_quantity, is_active, deleted_at FROM products WHERE id = ?',
  );
  const variantCount = db.prepare(
    'SELECT COUNT(*) AS n FROM product_variants WHERE product_id = ? AND is_active = 1 AND archived_at IS NULL',
  );
  const variantStmt = db.prepare(
    'SELECT id FROM product_variants WHERE id = ? AND product_id = ? AND archived_at IS NULL',
  );
  return raw.map((entry, index) => {
    const slot = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const label = `Slot ${index + 1}`;
    const name = typeof slot.name === 'string' ? slot.name.trim() : '';
    if (!name || name.length > DEAL_SLOT_NAME_MAX_LENGTH) {
      throw badRequest(`${label} needs a name of at most ${DEAL_SLOT_NAME_MAX_LENGTH} characters`);
    }
    const quantity = slot.quantity === undefined ? 1 : slot.quantity;
    if (
      !Number.isInteger(quantity) ||
      (quantity as number) < 1 ||
      (quantity as number) > DEAL_MAX_SLOT_QUANTITY
    ) {
      throw badRequest(
        `${label} quantity must be a whole number from 1 to ${DEAL_MAX_SLOT_QUANTITY}`,
      );
    }
    const options = Array.isArray(slot.options) ? slot.options : [];
    if (options.length === 0 || options.length > DEAL_MAX_OPTIONS_PER_SLOT) {
      throw badRequest(`${label} needs 1 to ${DEAL_MAX_OPTIONS_PER_SLOT} items`);
    }
    const seen = new Set<string>();
    const normalizedOptions = options.map((rawOption) => {
      const option =
        rawOption && typeof rawOption === 'object' ? (rawOption as Record<string, unknown>) : {};
      const productId = typeof option.product_id === 'string' ? option.product_id : '';
      const product = productId
        ? (productStmt.get(productId) as
            | {
                id: string;
                name: string;
                product_kind: string;
                allow_fractional_quantity: number;
                deleted_at: string | null;
              }
            | undefined)
        : undefined;
      if (!product || product.deleted_at) {
        throw badRequest(
          `${label} refers to a product that does not exist`,
          'deal_product_unknown',
        );
      }
      if (product.id === dealProductId || product.product_kind === 'deal') {
        throw badRequest(`${label}: a deal cannot contain another deal`, 'deal_nested');
      }
      if (Number(product.allow_fractional_quantity) === 1) {
        throw badRequest(
          `${label}: "${product.name}" is sold by weight and cannot be in a deal`,
          'deal_weighted_item',
        );
      }
      const variantId =
        typeof option.variant_id === 'string' && option.variant_id ? option.variant_id : null;
      const activeVariants = Number((variantCount.get(product.id) as { n: number }).n);
      if (variantId) {
        if (!variantStmt.get(variantId, product.id)) {
          throw badRequest(
            `${label}: the size of "${product.name}" was not found`,
            'deal_variant_unknown',
          );
        }
      } else if (activeVariants > 0) {
        throw badRequest(`${label}: choose a size for "${product.name}"`, 'deal_variant_required');
      }
      const priceDelta = option.price_delta === undefined ? 0 : option.price_delta;
      if (!isFiniteNonNegative(priceDelta)) {
        throw badRequest(`${label}: an upgrade price cannot be negative`);
      }
      const key = `${product.id}:${variantId ?? ''}`;
      if (seen.has(key)) throw badRequest(`${label} lists the same item twice`);
      seen.add(key);
      return { product_id: product.id, variant_id: variantId, price_delta: priceDelta };
    });
    return { name, quantity: quantity as number, options: normalizedOptions };
  });
}

/** Replaces a deal's contents and keeps the deal product itself out of kitchen and stock. */
export function saveDealSlots(db: Db, dealProductId: string, slots: NormalizedSlot[]): void {
  db.prepare('DELETE FROM deal_slots WHERE deal_product_id = ?').run(dealProductId);
  const insertSlot = db.prepare(
    'INSERT INTO deal_slots (id, deal_product_id, name, quantity, sort_order) VALUES (?, ?, ?, ?, ?)',
  );
  const insertOption = db.prepare(`
    INSERT INTO deal_slot_options (id, slot_id, product_id, variant_id, price_delta, sort_order)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  slots.forEach((slot, slotIndex) => {
    const slotId = randomUUID();
    insertSlot.run(slotId, dealProductId, slot.name, slot.quantity, slotIndex);
    slot.options.forEach((option, optionIndex) => {
      insertOption.run(
        randomUUID(),
        slotId,
        option.product_id,
        option.variant_id,
        option.price_delta,
        optionIndex,
      );
    });
  });
  enforceDealProductShape(db, dealProductId);
}

/** A deal is never cooked or stocked itself: its components are. */
export function enforceDealProductShape(db: Db, productId: string): void {
  db.prepare(`
    UPDATE products SET product_kind = 'deal', requires_kitchen = 0, track_inventory = 0,
      inventory_product_id = NULL, inventory_deduction_quantity = NULL, allow_fractional_quantity = 0
    WHERE id = ?
  `).run(productId);
  db.prepare('DELETE FROM addon_group_product WHERE product_id = ?').run(productId);
}

interface SlotRow {
  id: string;
  deal_product_id: string;
  name: string;
  quantity: number;
}

interface OptionRow {
  id: string;
  slot_id: string;
  product_id: string;
  variant_id: string | null;
  price_delta: number;
  product_name: string;
  variant_name: string | null;
  available: number;
}

function loadSlots(db: Db, productIds: string[]): Map<string, DealSlot[]> {
  const byProduct = new Map<string, DealSlot[]>();
  if (productIds.length === 0) return byProduct;
  const ids = JSON.stringify(productIds);
  const slots = db
    .prepare(`
      SELECT id, deal_product_id, name, quantity FROM deal_slots
      WHERE deal_product_id IN (SELECT value FROM json_each(?))
      ORDER BY deal_product_id, sort_order, id
    `)
    .all(ids) as SlotRow[];
  const options = db
    .prepare(`
      SELECT o.id, o.slot_id, o.product_id, o.variant_id, o.price_delta,
        p.name AS product_name, v.name AS variant_name,
        CASE WHEN p.deleted_at IS NULL AND p.is_active = 1
          AND (o.variant_id IS NULL OR (v.is_active = 1 AND v.archived_at IS NULL))
          THEN 1 ELSE 0 END AS available
      FROM deal_slot_options o
      JOIN deal_slots s ON s.id = o.slot_id
      JOIN products p ON p.id = o.product_id
      LEFT JOIN product_variants v ON v.id = o.variant_id
      WHERE s.deal_product_id IN (SELECT value FROM json_each(?))
      ORDER BY o.slot_id, o.sort_order, o.id
    `)
    .all(ids) as OptionRow[];
  const slotById = new Map<string, DealSlot>();
  for (const row of slots) {
    const slot: DealSlot = {
      id: row.id,
      name: row.name,
      quantity: Number(row.quantity),
      options: [],
    };
    slotById.set(row.id, slot);
    const list = byProduct.get(row.deal_product_id) ?? [];
    list.push(slot);
    byProduct.set(row.deal_product_id, list);
  }
  for (const row of options) {
    slotById.get(row.slot_id)?.options.push({
      id: row.id,
      product_id: row.product_id,
      variant_id: row.variant_id,
      price_delta: Number(row.price_delta),
      product_name: row.product_name,
      variant_name: row.variant_name,
      is_available: Number(row.available) === 1,
    });
  }
  return byProduct;
}

export function getDealDefinition(db: Db, productId: string): DealDefinition {
  return { product_id: productId, slots: loadSlots(db, [productId]).get(productId) ?? [] };
}

/** Every deal's contents, for the menu surfaces that sell deals. */
export function listDealDefinitions(db: Db): DealDefinition[] {
  const ids = (
    db
      .prepare("SELECT id FROM products WHERE product_kind = 'deal' AND deleted_at IS NULL")
      .all() as { id: string }[]
  ).map((row) => row.id);
  const slots = loadSlots(db, ids);
  return ids.map((id) => ({ product_id: id, slots: slots.get(id) ?? [] }));
}

// ── Ordering ────────────────────────────────────────────────────────────────

interface DealLineMeta {
  role: 'parent' | 'child';
  priceDelta: number;
  parent?: DealLineMeta;
  slotName?: string;
  insertedId?: number | bigint;
}

/** Deal roles ride beside the order line objects, so request payloads never carry them. */
const dealLines = new WeakMap<object, DealLineMeta>();

export interface DealOrderItemInput {
  product_id: string;
  quantity: number;
  variant_id?: string | null;
  special_instructions?: string | null;
  addons?: unknown;
  deal_selections?: unknown;
  [key: string]: unknown;
}

function parseSelections(raw: unknown): DealSelectionInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('deal_selections must be an array');
  return raw.map((entry) => {
    const selection = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    if (typeof selection.slot_id !== 'string' || typeof selection.option_id !== 'string') {
      throw badRequest('Each deal selection needs a slot_id and an option_id');
    }
    return {
      slot_id: selection.slot_id,
      option_id: selection.option_id,
      special_instructions:
        typeof selection.special_instructions === 'string' ? selection.special_instructions : null,
    };
  });
}

/**
 * Replaces each ordered deal with its parent line followed by one child line per slot. Lines that
 * are not deals pass through unchanged. Selections are checked against the live catalog.
 */
export function expandDealItems<T extends DealOrderItemInput>(db: Db, items: T[]): T[] {
  const kindStmt = db.prepare('SELECT id, name, product_kind FROM products WHERE id = ?');
  const expanded: T[] = [];
  for (const item of items) {
    const product = kindStmt.get(item?.product_id) as
      | { id: string; name: string; product_kind: string }
      | undefined;
    if (!product || product.product_kind !== 'deal') {
      if (item && item.deal_selections !== undefined && item.deal_selections !== null) {
        throw badRequest('deal_selections can only be sent for a deal');
      }
      expanded.push(item);
      continue;
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      throw badRequest(`"${product.name}" must be ordered in whole numbers`);
    }
    if (Array.isArray(item.addons) && item.addons.length > 0) {
      throw badRequest(
        `"${product.name}" is a deal and does not take add-ons`,
        'deal_addons_unsupported',
      );
    }
    if (item.variant_id) throw badRequest(`"${product.name}" is a deal and has no sizes`);
    const slots = getDealDefinition(db, product.id).slots;
    if (slots.length === 0) {
      throw new DealError(`"${product.name}" has no items set up yet`, 409, 'deal_empty');
    }
    const selections = parseSelections(item.deal_selections);
    const bySlot = new Map<string, DealSelectionInput>();
    for (const selection of selections) {
      if (!slots.some((slot) => slot.id === selection.slot_id)) {
        throw badRequest(
          `A selection for "${product.name}" refers to an unknown slot`,
          'deal_slot_unknown',
        );
      }
      if (bySlot.has(selection.slot_id)) {
        throw badRequest(`"${product.name}" has two choices for the same slot`);
      }
      bySlot.set(selection.slot_id, selection);
    }

    const parentMeta: DealLineMeta = { role: 'parent', priceDelta: 0 };
    const parent = { ...item, addons: [], deal_selections: undefined } as T;
    const children: T[] = [];
    for (const slot of slots) {
      const selection = bySlot.get(slot.id);
      const option = selection
        ? slot.options.find((candidate) => candidate.id === selection.option_id)
        : slot.options.length === 1
          ? slot.options[0]
          : undefined;
      if (!option) {
        throw badRequest(
          selection
            ? `"${slot.name}" in "${product.name}" has no such choice`
            : `Choose ${slot.name} for "${product.name}"`,
          selection ? 'deal_option_unknown' : 'deal_selection_required',
        );
      }
      if (!option.is_available) {
        throw new DealError(
          `${option.product_name} in "${product.name}" is not available right now`,
          409,
          'deal_option_unavailable',
        );
      }
      parentMeta.priceDelta += option.price_delta;
      const child = {
        product_id: option.product_id,
        variant_id: option.variant_id,
        quantity: slot.quantity * item.quantity,
        special_instructions: selection?.special_instructions || null,
        addons: [],
      } as unknown as T;
      dealLines.set(child, {
        role: 'child',
        priceDelta: 0,
        parent: parentMeta,
        slotName: slot.name,
      });
      children.push(child);
    }
    dealLines.set(parent, parentMeta);
    expanded.push(parent, ...children);
  }
  return expanded;
}

/** Deal lines skip catalog add-on resolution: deals and their components take no add-ons. */
export function isDealLineInput(item: object): boolean {
  return dealLines.has(item);
}

/** The menu price of a line, adjusted for deals: upgrades on the parent, zero on components. */
export function dealAdjustedUnitPrice(item: object, menuUnitPrice: number): number {
  const meta = dealLines.get(item);
  if (!meta) return menuUnitPrice;
  return meta.role === 'child' ? 0 : menuUnitPrice + meta.priceDelta;
}

/** Records an inserted line; a component is linked to the deal line inserted before it. */
export function recordDealLine(db: Db, item: object, orderItemId: number | bigint): void {
  const meta = dealLines.get(item);
  if (!meta) return;
  meta.insertedId = orderItemId;
  if (meta.role === 'child' && meta.parent?.insertedId !== undefined) {
    db.prepare(
      'UPDATE order_items SET parent_order_item_id = ?, deal_slot_name = ? WHERE id = ?',
    ).run(meta.parent.insertedId, meta.slotName ?? null, orderItemId);
  }
}

// ── Guards and cascades on existing lines ──────────────────────────────────

export const DEAL_COMPONENT_LOCKED = 'deal_component_locked';

/** Components follow their deal: they cannot be edited, discounted or cancelled alone. */
export function assertNotDealComponent(
  row: { parent_order_item_id?: number | null } | undefined,
): void {
  if (row?.parent_order_item_id) {
    throw new DealError(
      'This item is part of a deal. Change the deal line instead.',
      409,
      DEAL_COMPONENT_LOCKED,
    );
  }
}

export function isDealProduct(db: Db, productId: string | null | undefined): boolean {
  if (!productId) return false;
  const row = db.prepare('SELECT product_kind FROM products WHERE id = ?').get(productId) as
    | { product_kind: string }
    | undefined;
  return row?.product_kind === 'deal';
}

/** Quantity edits and replacements are not offered for deal lines yet; cancel and re-add instead. */
export function assertDealLineEditable(
  db: Db,
  row: { product_id: string; parent_order_item_id?: number | null },
  replacementProductId?: string | null,
): void {
  assertNotDealComponent(row);
  if (isDealProduct(db, row.product_id) || isDealProduct(db, replacementProductId)) {
    throw new DealError(
      'A deal line cannot be edited. Cancel it and add the deal again.',
      409,
      'deal_edit_unsupported',
    );
  }
}

/** The live component lines of a deal line. */
export function dealComponentRows<T = Record<string, unknown>>(
  db: Db,
  parentOrderItemId: number | string,
): T[] {
  return db
    .prepare(
      "SELECT * FROM order_items WHERE parent_order_item_id = ? AND status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded') ORDER BY id",
    )
    .all(parentOrderItemId) as T[];
}

/** Marks a deal's components voided or refunded with their parent; they carry no money. */
export function settleDealComponents(
  db: Db,
  parentOrderItemId: number | string,
  status: 'voided' | 'refunded',
  at: string,
): void {
  db.prepare(`
    UPDATE order_items SET status = ?, voided_at = ?, updated_at = ?
    WHERE parent_order_item_id = ? AND status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded')
  `).run(status, at, at, parentOrderItemId);
}

const STARTED_STATUSES = ['preparing', 'ready', 'served'];

/**
 * A deal line's progress is its kitchen components': started once any of them is. Ready-made
 * components are served on sale, so they only decide when the deal has no kitchen component.
 */
export function effectiveLineStatus(db: Db, row: { id: number | string; status: string }): string {
  const components = dealComponentRows<{ status: string; requires_kitchen: number }>(db, row.id);
  if (components.length === 0) return row.status;
  const kitchen = components.filter((component) => Number(component.requires_kitchen) !== 0);
  if (kitchen.length === 0) return row.status;
  return kitchen.some((component) => STARTED_STATUSES.includes(component.status))
    ? 'served'
    : 'pending';
}

/** A cancelled deal is added again rather than restored, so its components stay consistent. */
export function assertDealLineRestorable(
  db: Db,
  row: { id: number | string; parent_order_item_id?: number | null },
): void {
  assertNotDealComponent(row);
  const hasComponents = db
    .prepare('SELECT 1 FROM order_items WHERE parent_order_item_id = ? LIMIT 1')
    .get(row.id);
  if (hasComponents) {
    throw new DealError(
      'A cancelled deal cannot be restored. Add the deal again instead.',
      409,
      'deal_restore_unsupported',
    );
  }
}

/**
 * Product create/update hook: a deal product takes `deal_slots` and no sizes or add-on groups.
 * The kind is fixed at creation, so an item never turns into a deal or back.
 */
export function applyDealContents(
  db: Db,
  productId: string,
  body: Record<string, unknown>,
  existing?: { product_kind?: string | null },
): void {
  const kind = existing ? (existing.product_kind ?? 'item') : (body.product_kind ?? 'item');
  if (kind !== 'item' && kind !== 'deal') throw badRequest('product_kind must be item or deal');
  if (existing && body.product_kind !== undefined && body.product_kind !== kind) {
    throw badRequest('A product cannot change between item and deal', 'deal_kind_immutable');
  }
  if (kind !== 'deal') {
    if (body.deal_slots !== undefined) throw badRequest('deal_slots can only be set on a deal');
    return;
  }
  if (Array.isArray(body.variants) && body.variants.length > 0) {
    throw badRequest('A deal has no sizes; put sized items inside the deal instead');
  }
  if (Array.isArray(body.addon_group_ids) && body.addon_group_ids.length > 0) {
    throw badRequest('A deal does not take add-on groups', 'deal_addons_unsupported');
  }
  if (!existing || body.deal_slots !== undefined) {
    saveDealSlots(db, productId, normalizeDealSlots(db, productId, body.deal_slots));
  } else {
    enforceDealProductShape(db, productId);
  }
}
