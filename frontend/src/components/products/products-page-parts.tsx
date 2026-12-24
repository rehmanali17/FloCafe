'use client';

import { useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Addon } from '@/lib/types';

/** Pieces of the Products page that do not depend on its state. */
export type TabType = 'products' | 'categories' | 'addons';

/** One editable add-on row inside the add-on group editor. */
export interface AddonEditorRow {
  id?: number | string;
  name: string;
  price: number;
  max_quantity: string;
  is_active?: boolean;
  track_inventory: boolean;
  stock_quantity: string;
  low_stock_threshold: string;
  /**
   * Set only when the merchant edits the stock box. The addon API reads a
   * submitted stock_quantity as an absolute set and writes a ledger movement,
   * so re-saving a group must not overwrite stock an order has since moved.
   */
  stock_edited: boolean;
  tax_category_id?: Addon['tax_category_id'];
  tax_behavior?: Addon['tax_behavior'];
  inherit_parent_tax_category?: Addon['inherit_parent_tax_category'];
}

export function resolveProductsTab(value: string | null | undefined): TabType {
  return value === 'categories' || value === 'addons' ? value : 'products';
}

export function ProductsTabQuerySync({ onTabChange }: { onTabChange: (tab: TabType) => void }) {
  const tabParam = useSearchParams()?.get('tab');

  useEffect(() => {
    onTabChange(resolveProductsTab(tabParam));
  }, [tabParam, onTabChange]);

  return null;
}

export function taxCategoryOptionLabel(tc: {
  label: string;
  rate_percent?: number | null;
}): string {
  return tc.rate_percent != null ? `${tc.label} (${tc.rate_percent}%)` : tc.label;
}
