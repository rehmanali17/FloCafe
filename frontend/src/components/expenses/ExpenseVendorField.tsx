'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Plus } from 'lucide-react';
import type { Vendor } from '@shared/vendors';
import VendorFormDialog from './VendorFormDialog';

const FIELD =
  'w-full rounded-lg border border-border px-3 py-2 outline-none focus:ring-2 focus:ring-brand';

interface ExpenseVendorFieldProps {
  vendors: Vendor[];
  vendorId: string;
  payee: string;
  canAddVendor: boolean;
  onVendorChange: (vendorId: string) => void;
  onPayeeChange: (payee: string) => void;
  onVendorCreated: (vendor: Vendor) => void;
}

/**
 * Who the expense was paid to: a saved vendor, or a payee typed in when the vendor is not saved.
 * A vendor added here is selected straight away, prefilled from any payee already typed.
 */
export default function ExpenseVendorField({
  vendors,
  vendorId,
  payee,
  canAddVendor,
  onVendorChange,
  onPayeeChange,
  onVendorCreated,
}: ExpenseVendorFieldProps) {
  const t = useTranslations('expenses');
  const [adding, setAdding] = useState(false);
  // Active vendors, plus the linked one even if it has since been deactivated.
  const choices = vendors.filter((vendor) => vendor.is_active || vendor.id === vendorId);

  return (
    <div className="flex gap-3">
      <div className="flex-1">
        <div className="mb-1 flex items-center justify-between gap-2">
          <label className="block text-sm font-medium" htmlFor="expense-vendor">
            {t('vendor')}
          </label>
          {canAddVendor && (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="inline-flex items-center gap-0.5 text-xs font-medium text-brand hover:underline"
              data-testid="expense-form-add-vendor"
            >
              <Plus size={12} />
              {t('addVendor')}
            </button>
          )}
        </div>
        <select
          id="expense-vendor"
          data-testid="expense-form-vendor"
          value={vendorId}
          onChange={(event) => onVendorChange(event.target.value)}
          className={FIELD}
        >
          <option value="">{t('noVendor')}</option>
          {choices.map((vendor) => (
            <option key={vendor.id} value={vendor.id}>
              {vendor.name}
            </option>
          ))}
        </select>
      </div>
      {!vendorId && (
        <div className="flex-1">
          <label className="mb-1 block text-sm font-medium" htmlFor="expense-payee">
            {t('payee')}
          </label>
          <input
            id="expense-payee"
            data-testid="expense-form-payee"
            value={payee}
            onChange={(event) => onPayeeChange(event.target.value)}
            className={FIELD}
          />
        </div>
      )}
      {adding && (
        <VendorFormDialog
          open
          vendor={null}
          initialName={payee.trim()}
          onClose={() => setAdding(false)}
          onSaved={(vendor) => {
            setAdding(false);
            onVendorCreated(vendor);
            onVendorChange(vendor.id);
          }}
        />
      )}
    </div>
  );
}
