/**
 * Vendors: suppliers and service providers. An expense may link a vendor; the expense keeps the
 * vendor's name as its payee, so renaming or deactivating a vendor never rewrites past expenses.
 * Vendors are deactivated rather than deleted because expenses keep pointing at them.
 */
import { randomUUID } from 'crypto';
import { getDatabase, now } from '../db';
import {
  VENDOR_FIELD_LIMITS,
  type Vendor,
  type VendorTextField,
  type VendorWithTotals,
} from '../../shared/vendors';

type Db = ReturnType<typeof getDatabase>;

export class VendorError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'VendorError';
  }
}

const bad = (message: string, code = 'vendor_invalid') => new VendorError(message, 400, code);

function text(value: unknown, field: VendorTextField, required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw bad(`${field} must be text`);
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    if (required) throw bad(`${field} is required`);
    return null;
  }
  const max = VENDOR_FIELD_LIMITS[field];
  if (trimmed.length > max) throw bad(`${field} must be at most ${max} characters`);
  return trimmed;
}

const nameKey = (name: string) => name.toLocaleLowerCase();

interface VendorRow extends Omit<Vendor, 'is_active'> {
  is_active: number;
}

function projectVendor(row: VendorRow): Vendor {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    contact_person: row.contact_person,
    address: row.address,
    tax_id: row.tax_id,
    notes: row.notes,
    is_active: Number(row.is_active) === 1,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getVendor(db: Db, id: string): Vendor {
  const row = db.prepare('SELECT * FROM vendors WHERE id = ?').get(id) as VendorRow | undefined;
  if (!row) throw new VendorError('Vendor not found', 404, 'vendor_not_found');
  return projectVendor(row);
}

/** Totals count active expenses in the store currency; unpaid is what the ledger has not settled. */
export function listVendors(db: Db, currency: string, includeInactive = false): VendorWithTotals[] {
  const rows = db
    .prepare(
      `
      SELECT v.*,
        COUNT(e.id) AS expense_count,
        COALESCE(SUM(e.amount_minor), 0) AS incurred_minor,
        COALESCE(SUM(e.amount_minor - COALESCE((
          SELECT SUM(CASE WHEN p.reversal_of IS NULL THEN p.amount_minor ELSE -p.amount_minor END)
          FROM expense_payments p WHERE p.expense_id = e.id
        ), 0)), 0) AS due_minor
      FROM vendors v
      LEFT JOIN expenses e
        ON e.vendor_id = v.id AND e.voided_at IS NULL AND e.currency_code = ?
      ${includeInactive ? '' : 'WHERE v.is_active = 1'}
      GROUP BY v.id
      ORDER BY v.is_active DESC, v.name COLLATE NOCASE, v.id
    `,
    )
    .all(currency) as (VendorRow & {
    expense_count: number;
    incurred_minor: number;
    due_minor: number;
  })[];
  return rows.map((row) => ({
    ...projectVendor(row),
    expense_count: Number(row.expense_count),
    incurred_minor: Number(row.incurred_minor),
    due_minor: Math.max(0, Number(row.due_minor)),
  }));
}

export interface VendorFields {
  name?: unknown;
  phone?: unknown;
  contact_person?: unknown;
  address?: unknown;
  tax_id?: unknown;
  notes?: unknown;
  is_active?: unknown;
}

function isNameTaken(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? '');
  return message.includes('UNIQUE') && message.includes('vendors');
}

function nameTaken(): VendorError {
  return new VendorError('An active vendor already has this name', 409, 'vendor_name_taken');
}

export function createVendor(db: Db, input: VendorFields, actorUserId: string): Vendor {
  const id = `ven_${randomUUID()}`;
  const name = text(input.name, 'name', true) as string;
  const timestamp = now();
  try {
    db.prepare(`
      INSERT INTO vendors (id, name, name_key, phone, contact_person, address, tax_id, notes,
        is_active, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      id,
      name,
      nameKey(name),
      text(input.phone, 'phone'),
      text(input.contact_person, 'contact_person'),
      text(input.address, 'address'),
      text(input.tax_id, 'tax_id'),
      text(input.notes, 'notes'),
      actorUserId,
      timestamp,
      timestamp,
    );
  } catch (error) {
    if (isNameTaken(error)) throw nameTaken();
    throw error;
  }
  return getVendor(db, id);
}

/** Only the fields sent change; past expenses keep the payee name they were recorded with. */
export function updateVendor(db: Db, id: string, input: VendorFields): Vendor {
  const current = getVendor(db, id);
  const has = (key: keyof VendorFields) => Object.prototype.hasOwnProperty.call(input, key);
  if (has('is_active') && typeof input.is_active !== 'boolean') {
    throw bad('is_active must be true or false');
  }
  const name = has('name') ? (text(input.name, 'name', true) as string) : current.name;
  const pick = (field: Exclude<VendorTextField, 'name'>) =>
    has(field) ? text(input[field], field) : current[field];
  try {
    db.prepare(`
      UPDATE vendors SET name = ?, name_key = ?, phone = ?, contact_person = ?, address = ?,
        tax_id = ?, notes = ?, is_active = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name,
      nameKey(name),
      pick('phone'),
      pick('contact_person'),
      pick('address'),
      pick('tax_id'),
      pick('notes'),
      (has('is_active') ? input.is_active : current.is_active) ? 1 : 0,
      now(),
      id,
    );
  } catch (error) {
    if (isNameTaken(error)) throw nameTaken();
    throw error;
  }
  return getVendor(db, id);
}

/**
 * The vendor link of an expense write. A linked vendor supplies the payee name; without one the
 * typed payee stands. A deactivated vendor can stay linked (an edit keeps its vendor) but cannot
 * be newly chosen through the vendor list, which offers active vendors only.
 */
export function resolveExpenseVendor(
  db: Db,
  vendorId: unknown,
  payee: string | null,
): { vendorId: string | null; payee: string | null } {
  if (vendorId === undefined || vendorId === null || vendorId === '') {
    return { vendorId: null, payee };
  }
  if (typeof vendorId !== 'string') throw bad('vendor_id must be text');
  const row = db.prepare('SELECT id, name FROM vendors WHERE id = ?').get(vendorId) as
    | { id: string; name: string }
    | undefined;
  if (!row) throw bad('The selected vendor was not found', 'vendor_not_found');
  return { vendorId: row.id, payee: row.name };
}
