/** Vendors: the suppliers and service providers an expense can be linked to. */

export const VENDOR_FIELD_LIMITS = {
  name: 120,
  phone: 40,
  contact_person: 120,
  address: 300,
  tax_id: 40,
  notes: 500,
} as const;

export type VendorTextField = keyof typeof VENDOR_FIELD_LIMITS;

export interface Vendor {
  id: string;
  name: string;
  phone: string | null;
  contact_person: string | null;
  address: string | null;
  tax_id: string | null;
  notes: string | null;
  is_active: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** A vendor with its active expenses in the store currency: how many, how much, and what is unpaid. */
export interface VendorWithTotals extends Vendor {
  expense_count: number;
  incurred_minor: number;
  due_minor: number;
}
