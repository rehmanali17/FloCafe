'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Phone, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';
import type { Vendor, VendorWithTotals } from '@shared/vendors';
import VendorFormDialog from './VendorFormDialog';

interface ExpenseVendorsButtonProps {
  vendors: VendorWithTotals[];
  currencyCode: string;
  onChanged: () => void;
}

/** The vendor list: contact details, what each vendor has billed, and what is still unpaid. */
export function ExpenseVendorsButton({
  vendors,
  currencyCode,
  onChanged,
}: ExpenseVendorsButtonProps) {
  const t = useTranslations('expenses');
  const tCommon = useTranslations('common');
  const currentTenant = useAuthStore((s) => s.currentTenant);
  const fmt = useFormatCurrency();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Vendor | null | undefined>(undefined);
  const [showInactive, setShowInactive] = useState(false);
  const shown = showInactive ? vendors : vendors.filter((vendor) => vendor.is_active);
  const canManage = tenantCan(currentTenant, 'expenses.manage');
  const factor = getCurrencyMinorUnitFactor(currencyCode);
  const money = (minor: number) => fmt(minor / factor);

  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => setOpen(true)}
        data-testid="expense-vendors-button"
      >
        {t('vendors')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="expense-vendors">
          <DialogHeader>
            <DialogTitle>{t('vendors')}</DialogTitle>
            <DialogDescription className="sr-only">{t('vendors')}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(event) => setShowInactive(event.target.checked)}
              />
              {t('showInactiveVendors')}
            </label>
            {canManage && (
              <Button size="sm" onClick={() => setEditing(null)} data-testid="vendor-add">
                <Plus size={14} className="me-1" />
                {t('addVendor')}
              </Button>
            )}
          </div>
          {shown.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{t('vendorsEmpty')}</p>
          ) : (
            <ul className="space-y-2">
              {shown.map((vendor) => (
                <li
                  key={vendor.id}
                  className="flex items-start gap-3 rounded-lg border border-border p-3 text-sm"
                  data-testid="vendor-row"
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 font-semibold text-foreground">
                      <span className="truncate">{vendor.name}</span>
                      {!vendor.is_active && (
                        <span className="rounded-full bg-muted px-2 text-xs font-medium text-muted-foreground">
                          {tCommon('inactive')}
                        </span>
                      )}
                    </p>
                    {(vendor.phone || vendor.contact_person) && (
                      <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-muted-foreground">
                        {vendor.phone && <Phone size={11} className="shrink-0" />}
                        {[vendor.phone, vendor.contact_person].filter(Boolean).join(' · ')}
                      </p>
                    )}
                    <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                      {t('vendorExpenses', { count: vendor.expense_count })} ·{' '}
                      {t('vendorSpent', { amount: money(vendor.incurred_minor) })}
                      {vendor.due_minor > 0 && (
                        <span className="font-semibold text-amber-700 dark:text-amber-300">
                          {' · '}
                          {t('vendorDue', { amount: money(vendor.due_minor) })}
                        </span>
                      )}
                    </p>
                  </div>
                  {canManage && (
                    <Button variant="ghost" size="sm" onClick={() => setEditing(vendor)}>
                      {tCommon('edit')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
      {editing !== undefined && (
        <VendorFormDialog
          key={editing?.id ?? 'new'}
          open
          vendor={editing}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            onChanged();
          }}
        />
      )}
    </>
  );
}
