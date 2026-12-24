'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2, X } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { extractApiErrorMessage } from '@/lib/api-error';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import type { PayrollEmployee, PayrollPayType } from '@shared/payroll';

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

interface EmployeeFormModalProps {
  employee: PayrollEmployee | null;
  currencyCode: string;
  onClose: () => void;
  onSaved: () => void;
}

/** Adds or edits a person on the payroll: who they are and how they are paid. */
export default function EmployeeFormModal({
  employee,
  currencyCode,
  onClose,
  onSaved,
}: EmployeeFormModalProps) {
  const t = useTranslations('payroll');
  const tCommon = useTranslations('common');
  const factor = getCurrencyMinorUnitFactor(employee?.currency_code || currencyCode);
  const [name, setName] = useState(employee?.name ?? '');
  const [phone, setPhone] = useState(employee?.phone ?? '');
  const [jobTitle, setJobTitle] = useState(employee?.job_title ?? '');
  const [payType, setPayType] = useState<PayrollPayType>(employee?.pay_type ?? 'monthly');
  const [rate, setRate] = useState(employee ? String(employee.rate_minor / factor) : '');
  const [startDate, setStartDate] = useState(employee?.start_date ?? '');
  const [notes, setNotes] = useState(employee?.notes ?? '');
  const [active, setActive] = useState(employee?.is_active ?? true);
  const [saving, setSaving] = useState(false);

  const rateMinor = Math.round(Number(rate) * factor);
  const valid =
    name.trim().length > 0 && rate !== '' && Number.isFinite(rateMinor) && rateMinor >= 0;

  const save = async () => {
    const body = {
      name: name.trim(),
      phone: phone.trim() || null,
      job_title: jobTitle.trim() || null,
      pay_type: payType,
      rate_minor: rateMinor,
      start_date: startDate || null,
      notes: notes.trim() || null,
      ...(employee ? { is_active: active } : {}),
    };
    setSaving(true);
    try {
      if (employee) await api.patch(`/payroll/employees/${employee.id}`, body);
      else await api.post('/payroll/employees', body);
      toast.success(t('saved'));
      onSaved();
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="employee-form-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      data-testid="payroll-employee-form"
    >
      <div className="flex max-h-[92vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-border p-5">
          <h2 id="employee-form-title" className="text-lg font-bold text-foreground">
            {employee ? t('editEmployee') : t('addEmployee')}
          </h2>
          <button
            onClick={onClose}
            aria-label={tCommon('close')}
            className="touch-target rounded-full text-muted-foreground hover:text-foreground"
          >
            <X size={20} />
          </button>
        </div>
        <div className="grid flex-1 grid-cols-2 gap-3 overflow-y-auto p-5 text-sm">
          <label className="col-span-2">
            <span className="mb-1 block text-muted-foreground">{t('name')}</span>
            <input
              className={FIELD}
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="payroll-employee-name"
            />
          </label>
          <label>
            <span className="mb-1 block text-muted-foreground">{t('jobTitle')}</span>
            <input
              className={FIELD}
              value={jobTitle}
              onChange={(e) => setJobTitle(e.target.value)}
            />
          </label>
          <label>
            <span className="mb-1 block text-muted-foreground">{t('phone')}</span>
            <input
              className={FIELD}
              value={phone}
              inputMode="tel"
              onChange={(e) => setPhone(e.target.value)}
            />
          </label>
          <label>
            <span className="mb-1 block text-muted-foreground">{t('payType')}</span>
            <select
              className={FIELD}
              value={payType}
              onChange={(e) => setPayType(e.target.value as PayrollPayType)}
              data-testid="payroll-employee-pay-type"
            >
              <option value="monthly">{t('payMonthly')}</option>
              <option value="daily">{t('payDaily')}</option>
            </select>
          </label>
          <label>
            <span className="mb-1 block text-muted-foreground">
              {payType === 'monthly' ? t('payMonthly') : t('payDaily')} ({currencyCode})
            </span>
            <input
              className={FIELD}
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              data-testid="payroll-employee-rate"
            />
          </label>
          <label>
            <span className="mb-1 block text-muted-foreground">{t('startDate')}</span>
            <input
              className={FIELD}
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </label>
          {employee && (
            <label className="flex items-center gap-2 self-end pb-2">
              <input
                type="checkbox"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
              />
              {tCommon('active')}
            </label>
          )}
          <label className="col-span-2">
            <span className="mb-1 block text-muted-foreground">{t('notes')}</span>
            <textarea
              className={FIELD}
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t border-border p-5">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button
            onClick={() => void save()}
            disabled={!valid || saving}
            data-testid="payroll-employee-save"
          >
            {saving && <Loader2 size={16} className="animate-spin" />}
            {tCommon('save')}
          </Button>
        </div>
      </div>
    </div>
  );
}
