/** Catalog-authoritative add-on resolution for order lines. */
import type { getDatabase } from '../db';
import { describeStockRefusal, InventoryServiceError } from './inventory';

/** Resolves and validates item add-ons against catalog to enforce authoritative pricing. */
export function resolveItemAddons(
  db: ReturnType<typeof getDatabase>,
  productId: string,
  addons: any[] | null | undefined,
  itemQuantity: unknown,
  options?: { deferStockDeduction?: boolean },
): {
  id: string;
  name: string;
  price: number;
  quantity: number;
  inventory_deducted_quantity: number;
}[] {
  const addonInputs = Array.isArray(addons) ? addons : [];

  const product = db.prepare('SELECT category_id FROM products WHERE id = ?').get(productId) as
    | { category_id: string | null }
    | undefined;
  const productGroupIds = (
    db
      .prepare('SELECT addon_group_id FROM addon_group_product WHERE product_id = ?')
      .all(productId) as { addon_group_id: string }[]
  ).map((row) => row.addon_group_id);
  const categoryGroupIds = product?.category_id
    ? (
        db
          .prepare('SELECT addon_group_id FROM category_addon_groups WHERE category_id = ?')
          .all(product.category_id) as { addon_group_id: string }[]
      ).map((row) => row.addon_group_id)
    : [];
  const linkedGroupIds = new Set([...productGroupIds, ...categoryGroupIds]);

  const resolved: {
    id: string;
    name: string;
    price: number;
    quantity: number;
    inventory_deducted_quantity: number;
  }[] = [];
  const groupSelections = new Map<string, { totalQty: number; hasMultiQty: boolean }>();
  const addonQuantities = new Map<string, number>();

  for (const addon of addonInputs) {
    if (!addon) continue;
    if (!addon.id || typeof addon.id !== 'string') {
      throw new Error('Each add-on must reference a valid catalog add-on ID');
    }
    const catalog = db
      .prepare(`
      SELECT addons.*, addon_groups.is_active AS addon_group_is_active
      FROM addons LEFT JOIN addon_groups ON addon_groups.id = addons.addon_group_id
      WHERE addons.id = ?
    `)
      .get(addon.id) as
      | {
          id: string;
          addon_group_id: string | null;
          name: string;
          price: number;
          is_active: number;
          addon_group_is_active: number | null;
          track_inventory: number | null;
          stock_quantity: number | null;
          max_quantity: number | null;
        }
      | undefined;
    if (!catalog) {
      throw new Error(`Add-on "${addon.id}" was not found`);
    }
    if (
      catalog.is_active !== 1 ||
      (catalog.addon_group_id !== null && catalog.addon_group_is_active !== 1)
    ) {
      throw new Error(`Add-on "${catalog.name}" is not available`);
    }
    const addonGroupId = catalog.addon_group_id;
    if (!addonGroupId || !linkedGroupIds.has(addonGroupId)) {
      throw new Error(`Add-on "${catalog.name}" is not available for this product`);
    }

    const quantity = addon.quantity ?? 1;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
      throw Object.assign(
        new Error(`Invalid add-on quantity for "${catalog.name}": must be a positive integer`),
        { statusCode: 400, diagnosticCode: 'ADDON_QUANTITY_INVALID' },
      );
    }
    // Counted across entries, so repeating an add-on id cannot exceed its cap.
    const requestedQuantity = (addonQuantities.get(catalog.id) || 0) + quantity;
    if (catalog.max_quantity !== null && requestedQuantity > catalog.max_quantity) {
      throw Object.assign(
        new Error(
          `Add-on "${catalog.name}" exceeds its maximum quantity (${catalog.max_quantity})`,
        ),
        { statusCode: 400, diagnosticCode: 'ADDON_MAX_QUANTITY_EXCEEDED' },
      );
    }

    // One tracked add-on on a line consumes a whole item's worth: three burgers
    // with two extra bacon each take six, not two. An item quantity that is not
    // yet a positive number is refused by validateProductQuantity before the
    // order is written, so there is no requirement to check here.
    const unitCount = Number(itemQuantity);
    const requirement = Number.isFinite(unitCount) && unitCount > 0 ? unitCount * quantity : 0;
    let inventoryDeductedQuantity = 0;
    if (Number(catalog.track_inventory) === 1 && !options?.deferStockDeduction) {
      const available = Number(catalog.stock_quantity ?? 0);
      // Refusing is the point: a tracked add-on with nothing left must not be
      // silently substituted, so there is no variant-style fallback here.
      if (requirement - available > 1e-8) {
        throw new InventoryServiceError(
          400,
          `Add-on "${catalog.name}" is out of stock (requested ${requirement}, available ${available})`,
          describeStockRefusal('addon', available),
        );
      }
      inventoryDeductedQuantity = requirement;
    }

    resolved.push({
      id: catalog.id,
      name: catalog.name,
      price: Number(catalog.price) || 0,
      quantity,
      inventory_deducted_quantity: inventoryDeductedQuantity,
    });

    const qty = Math.max(1, Math.floor(quantity));
    const addonTotalQty = (addonQuantities.get(catalog.id) || 0) + qty;
    addonQuantities.set(catalog.id, addonTotalQty);
    const current = groupSelections.get(addonGroupId) || { totalQty: 0, hasMultiQty: false };
    groupSelections.set(addonGroupId, {
      totalQty: current.totalQty + qty,
      hasMultiQty: current.hasMultiQty || addonTotalQty > 1,
    });
  }

  // Validate every group linked to the product, not just ones with a selection —
  // otherwise a required group (e.g. Size) can be silently skipped by omitting `addons`.
  for (const groupId of linkedGroupIds) {
    const group = db
      .prepare('SELECT * FROM addon_groups WHERE id = ? AND is_active = 1')
      .get(groupId) as
      | {
          id: string;
          name: string;
          allow_multiple_quantities: number;
          max_selection: number | null;
          is_required: number;
          min_selection: number | null;
        }
      | undefined;
    if (!group) continue;
    const selection = groupSelections.get(groupId) || { totalQty: 0, hasMultiQty: false };

    if (!group.allow_multiple_quantities && selection.hasMultiQty) {
      throw new Error(`Add-on group "${group.name}" does not allow multiple quantities`);
    }

    if (
      group.max_selection !== null &&
      group.max_selection !== undefined &&
      selection.totalQty > group.max_selection
    ) {
      throw new Error(
        `Total add-on quantity for group "${group.name}" exceeds maximum allowed (${group.max_selection})`,
      );
    }

    const requiredMin = group.is_required
      ? Math.max(1, group.min_selection || 1)
      : group.min_selection || 0;
    if (requiredMin > 0 && selection.totalQty < requiredMin) {
      throw new Error(
        `Selection for group "${group.name}" requires at least ${requiredMin} item(s)`,
      );
    }
  }

  return resolved;
}
