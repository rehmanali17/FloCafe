'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2 } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { extractApiErrorMessage } from '@/lib/api-error';
import { VENDOR_FIELD_LIMITS, type Vendor } from '@shared/vendors';

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

interface VendorFormDialogProps {
  open: boolean;
  /** The vendor to edit, or null to add one. */
  vendor: Vendor | null;
  /** Prefills the name when a vendor is added from a typed payee. */
  initialName?: string;
  onClose: () => void;
  onSaved: (vendor: Vendor) => void;
}

/** Adds or edits a vendor: who they are and how to reach them. */
export default function VendorFormDialog({
  open,
  vendor,
  initialName = '',
  onClose,
  onSaved,
}: VendorFormDialogProps) {
  const t = useTranslations('expenses');
  const tCommon = useTranslations('common');
  const [name, setName] = useState(vendor?.name ?? initialName);
  const [phone, setPhone] = useState(vendor?.phone ?? '');
  const [contactPerson, setContactPerson] = useState(vendor?.contact_person ?? '');
  const [address, setAddress] = useState(vendor?.address ?? '');
  const [taxId, setTaxId] = useState(vendor?.tax_id ?? '');
  const [notes, setNotes] = useState(vendor?.notes ?? '');
  const [active, setActive] = useState(vendor?.is_active ?? true);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const body = {
      name: name.trim(),
      phone: phone.trim() || null,
      contact_person: contactPerson.trim() || null,
      address: address.trim() || null,
      tax_id: taxId.trim() || null,
      notes: notes.trim() || null,
      ...(vendor ? { is_active: active } : {}),
    };
    setSaving(true);
    try {
      const { data } = vendor
        ? await api.patch(`/vendors/${vendor.id}`, body)
        : await api.post('/vendors', body);
      toast.success(t('vendorSaved'));
      onSaved(data.vendor as Vendor);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('vendorSaveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const field = (
    id: string,
    label: string,
    value: string,
    onChange: (value: string) => void,
    max: number,
    extra: { inputMode?: 'tel'; wide?: boolean; testId?: string } = {},
  ) => (
    <label className={extra.wide ? 'col-span-2' : undefined} htmlFor={id}>
      <span className="mb-1 block text-muted-foreground">{label}</span>
      <input
        id={id}
        className={FIELD}
        value={value}
        maxLength={max}
        inputMode={extra.inputMode}
        onChange={(event) => onChange(event.target.value)}
        data-testid={extra.testId}
      />
    </label>
  );

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <DialogContent data-testid="vendor-form">
        <DialogHeader>
          <DialogTitle>{vendor ? t('editVendor') : t('addVendor')}</DialogTitle>
          <DialogDescription className="sr-only">{t('vendors')}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3 text-sm">
          {field('vendor-name', t('vendorName'), name, setName, VENDOR_FIELD_LIMITS.name, {
            wide: true,
            testId: 'vendor-form-name',
          })}
          {field('vendor-phone', t('phone'), phone, setPhone, VENDOR_FIELD_LIMITS.phone, {
            inputMode: 'tel',
            testId: 'vendor-form-phone',
          })}
          {field(
            'vendor-contact',
            t('contactPerson'),
            contactPerson,
            setContactPerson,
            VENDOR_FIELD_LIMITS.contact_person,
          )}
          {field('vendor-address', t('address'), address, setAddress, VENDOR_FIELD_LIMITS.address, {
            wide: true,
          })}
          {field('vendor-tax-id', t('taxId'), taxId, setTaxId, VENDOR_FIELD_LIMITS.tax_id)}
          {vendor && (
            <label className="flex items-center gap-2 self-end pb-2">
              <input
                type="checkbox"
                checked={active}
                onChange={(event) => setActive(event.target.checked)}
                data-testid="vendor-form-active"
              />
              {tCommon('active')}
            </label>
          )}
          <label className="col-span-2" htmlFor="vendor-notes">
            <span className="mb-1 block text-muted-foreground">{t('notes')}</span>
            <textarea
              id="vendor-notes"
              className={FIELD}
              rows={2}
              maxLength={VENDOR_FIELD_LIMITS.notes}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button
            onClick={() => void save()}
            disabled={!name.trim() || saving}
            data-testid="vendor-form-save"
          >
            {saving && <Loader2 size={16} className="animate-spin" />}
            {tCommon('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
