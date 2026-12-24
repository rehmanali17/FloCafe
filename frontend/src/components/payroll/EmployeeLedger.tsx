'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2, Printer, X } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { extractApiErrorMessage } from '@/lib/api-error';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';
import { buildPayslipHtml } from '@/lib/printer/payslip-print';
import { printMenuInBrowser, reservePrintGesture } from '@/lib/printer/menu-web-print';
import {
  defaultDayRate,
  isPayrollPayout,
  payrollEntrySign,
  type PayrollEmployee,
  type PayrollEntry,
  type PayrollEntryKind,
  type PayrollPayoutMethod,
  type PayrollTotals,
} from '@shared/payroll';

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

interface EmployeeLedgerProps {
  employee: PayrollEmployee;
  period: string;
  onClose: () => void;
  onChanged: () => void;
}

/** One employee's month: what they earned and were paid, with forms to record more. */
export default function EmployeeLedger({
  employee,
  period,
  onClose,
  onChanged,
}: EmployeeLedgerProps) {
  const t = useTranslations('payroll');
  const tCommon = useTranslations('common');
  const tPos = useTranslations('pos');
  const tExpenses = useTranslations('expenses');
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const fmt = useFormatCurrency();
  const { formatDateTime } = useFormatDate();
  const factor = getCurrencyMinorUnitFactor(employee.currency_code);
  const money = (minor: number) => fmt(minor / factor);
  const canManage = tenantCan(currentTenant, 'expenses.manage');
  const canPay = canManage && tenantCan(currentTenant, 'expenses.pay');
  const canReverse = canManage && tenantCan(currentTenant, 'expenses.reverse');

  const [entries, setEntries] = useState<PayrollEntry[] | null>(null);
  const [totals, setTotals] = useState<{ period: PayrollTotals; running: PayrollTotals } | null>(
    null,
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const [kind, setKind] = useState<PayrollEntryKind>(
    employee.pay_type === 'daily' ? 'wages' : 'advance',
  );
  const [amount, setAmount] = useState('');
  const [days, setDays] = useState('');
  const [dayRate, setDayRate] = useState('');
  const [method, setMethod] = useState<PayrollPayoutMethod>('cash');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [voiding, setVoiding] = useState<PayrollEntry | null>(null);
  const [voidReason, setVoidReason] = useState('');

  useEffect(() => {
    let active = true;
    api
      .get(`/payroll/employees/${employee.id}/entries`, { params: { period } })
      .then(({ data }) => {
        if (!active) return;
        setEntries(data.entries ?? []);
        setTotals({ period: data.period, running: data.running });
      })
      .catch(() => active && toast.error(t('loadFailed')));
    return () => {
      active = false;
    };
  }, [employee.id, period, refreshKey, t]);

  const kindLabel = (value: PayrollEntryKind) =>
    ({
      salary: t('kindSalary'),
      wages: t('kindWages'),
      bonus: t('kindBonus'),
      deduction: t('kindDeduction'),
      advance: t('kindAdvance'),
      payment: t('kindPayment'),
    })[value];
  const methodLabel = (value: PayrollPayoutMethod | null) =>
    value === 'cash'
      ? tPos('methodCash')
      : value === 'card'
        ? tPos('methodCard')
        : value === 'bank_transfer'
          ? tExpenses('methodBankTransfer')
          : value === 'other'
            ? tExpenses('methodOther')
            : '';

  // Pay type only orders the choices: anyone can take any entry.
  const kinds: PayrollEntryKind[] = [
    ...(employee.pay_type === 'monthly'
      ? (['salary', 'wages'] as const)
      : (['wages', 'salary'] as const)),
    'bonus',
    'deduction',
    ...(canPay ? (['advance', 'payment'] as const) : []),
  ];

  const record = async () => {
    const body: Record<string, unknown> = { kind, period, note: note.trim() || null };
    if (kind === 'wages') {
      body.days = Number(days);
      if (dayRate) body.rate_minor = Math.round(Number(dayRate) * factor);
    } else if (kind !== 'salary' || amount) body.amount_minor = Math.round(Number(amount) * factor);
    if (isPayrollPayout(kind)) body.method = method;
    setSaving(true);
    try {
      await api.post(`/payroll/employees/${employee.id}/entries`, body);
      toast.success(t('recorded'));
      setAmount('');
      setDays('');
      setDayRate('');
      setNote('');
      setRefreshKey((key) => key + 1);
      onChanged();
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const voidEntry = async () => {
    const reason = voidReason.trim();
    if (!voiding || !reason) return;
    try {
      await api.post(`/payroll/employees/${employee.id}/entries/${voiding.id}/void`, { reason });
      setVoiding(null);
      setVoidReason('');
      setRefreshKey((key) => key + 1);
      onChanged();
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    }
  };

  const printPayslip = async () => {
    const target = reservePrintGesture();
    try {
      const { data } = await api.get(`/payroll/employees/${employee.id}/payslip`, {
        params: { period },
      });
      const lines = (data.entries as PayrollEntry[]).map((entry) => ({
        label: kindLabel(entry.kind),
        detail: [
          entry.days ? t('daysAt', { days: entry.days, rate: money(entry.rate_minor ?? 0) }) : '',
          methodLabel(entry.method),
          entry.note ?? '',
        ]
          .filter(Boolean)
          .join(' · '),
        amount: `${payrollEntrySign(entry.kind) < 0 ? '−' : ''}${money(entry.amount_minor)}`,
      }));
      const html = buildPayslipHtml({
        title: t('payslip'),
        businessName: data.business_name || '',
        employeeName: employee.name,
        jobTitle: employee.job_title ?? '',
        periodLabel: t('month'),
        periodValue: period,
        lines,
        totals: [
          { label: t('earned'), amount: money(data.totals.period.earned_minor) },
          { label: t('paid'), amount: money(data.totals.period.paid_minor) },
          { label: t('balance'), amount: money(data.totals.period.balance_minor), strong: true },
          { label: t('owedToDate'), amount: money(data.totals.running.balance_minor) },
        ],
        footer: t('payslipFooter'),
      });
      printMenuInBrowser(html, target);
    } catch (error) {
      if (target && !target.closed) target.close();
      toast.error(extractApiErrorMessage(error, t('loadFailed')));
    }
  };

  const amountValid =
    kind === 'wages'
      ? Number(days) > 0 && defaultDayRate(employee, period) + Number(dayRate || 0) > 0
      : (kind === 'salary' && employee.pay_type === 'monthly') || Number(amount) > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="payroll-ledger-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      data-testid="payroll-ledger"
    >
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-start justify-between border-b border-border p-5">
          <div>
            <h2 id="payroll-ledger-title" className="text-lg font-bold text-foreground">
              {employee.name}
            </h2>
            <p className="text-sm text-muted-foreground">
              {period} · {employee.pay_type === 'monthly' ? t('payMonthly') : t('payDaily')}{' '}
              {money(employee.rate_minor)}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void printPayslip()}
              data-testid="payroll-payslip"
            >
              <Printer size={14} /> {t('payslip')}
            </Button>
            <button
              onClick={onClose}
              aria-label={tCommon('close')}
              className="touch-target rounded-full text-muted-foreground hover:text-foreground"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {totals && (
            <div
              className="grid grid-cols-4 gap-2 text-center text-sm"
              data-testid="payroll-ledger-totals"
            >
              {[
                [t('earned'), totals.period.earned_minor],
                [t('paid'), totals.period.paid_minor],
                [t('balance'), totals.period.balance_minor],
                [t('owedToDate'), totals.running.balance_minor],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl border border-border p-2">
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p className="font-semibold tabular-nums">{money(Number(value))}</p>
                </div>
              ))}
            </div>
          )}

          {canManage && (
            <div className="rounded-xl border border-border p-3" data-testid="payroll-entry-form">
              <div className="grid grid-cols-2 gap-2 text-sm">
                <label>
                  <span className="mb-1 block text-xs text-muted-foreground">{t('kind')}</span>
                  <select
                    className={FIELD}
                    value={kind}
                    onChange={(e) => setKind(e.target.value as PayrollEntryKind)}
                    data-testid="payroll-entry-kind"
                  >
                    {kinds.map((value) => (
                      <option key={value} value={value}>
                        {kindLabel(value)}
                      </option>
                    ))}
                  </select>
                </label>
                {kind === 'wages' ? (
                  <div className="grid grid-cols-2 gap-2">
                    <label>
                      <span className="mb-1 block text-xs text-muted-foreground">{t('days')}</span>
                      <input
                        className={FIELD}
                        type="number"
                        min="0.5"
                        step="0.5"
                        value={days}
                        onChange={(e) => setDays(e.target.value)}
                        data-testid="payroll-entry-days"
                      />
                    </label>
                    <label>
                      <span className="mb-1 block text-xs text-muted-foreground">
                        {t('dayRate')}
                      </span>
                      <input
                        className={FIELD}
                        type="number"
                        min="0"
                        step="any"
                        inputMode="decimal"
                        value={dayRate}
                        placeholder={String(defaultDayRate(employee, period) / factor)}
                        onChange={(e) => setDayRate(e.target.value)}
                        data-testid="payroll-entry-day-rate"
                      />
                    </label>
                  </div>
                ) : (
                  <label>
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {tCommon('amount')} ({employee.currency_code})
                    </span>
                    <input
                      className={FIELD}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      value={amount}
                      placeholder={
                        kind === 'salary' && employee.pay_type === 'monthly'
                          ? String(employee.rate_minor / factor)
                          : ''
                      }
                      onChange={(e) => setAmount(e.target.value)}
                      data-testid="payroll-entry-amount"
                    />
                    {kind === 'payment' && (totals?.running.balance_minor ?? 0) > 0 && (
                      <button
                        type="button"
                        className="mt-1 text-xs font-medium text-brand hover:underline"
                        onClick={() =>
                          setAmount(String((totals?.running.balance_minor ?? 0) / factor))
                        }
                        data-testid="payroll-pay-remaining"
                      >
                        {t('payRemaining', { amount: money(totals?.running.balance_minor ?? 0) })}
                      </button>
                    )}
                  </label>
                )}
                {isPayrollPayout(kind) && (
                  <label>
                    <span className="mb-1 block text-xs text-muted-foreground">{t('method')}</span>
                    <select
                      className={FIELD}
                      value={method}
                      onChange={(e) => setMethod(e.target.value as PayrollPayoutMethod)}
                      data-testid="payroll-entry-method"
                    >
                      {(['cash', 'card', 'bank_transfer', 'other'] as const).map((value) => (
                        <option key={value} value={value}>
                          {methodLabel(value)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className={isPayrollPayout(kind) ? '' : 'col-span-2'}>
                  <span className="mb-1 block text-xs text-muted-foreground">{t('note')}</span>
                  <input className={FIELD} value={note} onChange={(e) => setNote(e.target.value)} />
                </label>
              </div>
              <div className="mt-2 flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  {isPayrollPayout(kind) ? t('expenseHint') : ''}
                </p>
                <Button
                  size="sm"
                  onClick={() => void record()}
                  disabled={saving || !amountValid}
                  data-testid="payroll-entry-save"
                >
                  {saving && <Loader2 size={14} className="animate-spin" />}
                  {t('record')}
                </Button>
              </div>
            </div>
          )}

          {voiding && (
            <div className="flex items-end gap-2 rounded-xl border border-red-300 p-3 dark:border-red-500/40">
              <label className="flex-1 text-sm">
                <span className="mb-1 block text-xs text-muted-foreground">
                  {t('voidReason')} · {kindLabel(voiding.kind)} {money(voiding.amount_minor)}
                </span>
                <input
                  className={FIELD}
                  value={voidReason}
                  autoFocus
                  onChange={(e) => setVoidReason(e.target.value)}
                  data-testid="payroll-void-reason"
                />
              </label>
              <Button variant="outline" size="sm" onClick={() => setVoiding(null)}>
                {tCommon('cancel')}
              </Button>
              <Button
                size="sm"
                disabled={!voidReason.trim()}
                onClick={() => void voidEntry()}
                data-testid="payroll-void-confirm"
              >
                {t('voidEntry')}
              </Button>
            </div>
          )}

          <ul className="divide-y divide-border" data-testid="payroll-entries">
            {entries === null && (
              <Loader2 size={18} className="animate-spin text-muted-foreground" />
            )}
            {entries?.length === 0 && (
              <p className="py-4 text-sm text-muted-foreground">{t('noEntries')}</p>
            )}
            {(entries ?? []).map((entry) => {
              const voided = Boolean(entry.voided_at);
              const negative = payrollEntrySign(entry.kind) < 0;
              return (
                <li
                  key={entry.id}
                  className="flex items-center gap-3 py-2 text-sm"
                  data-testid="payroll-entry-row"
                >
                  <div className={`min-w-0 flex-1 ${voided ? 'line-through opacity-60' : ''}`}>
                    <p className="font-medium text-foreground">
                      {kindLabel(entry.kind)}
                      {entry.days
                        ? ` · ${t('daysAt', { days: entry.days, rate: money(entry.rate_minor ?? 0) })}`
                        : ''}
                      {entry.method ? ` · ${methodLabel(entry.method)}` : ''}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {formatDateTime(entry.created_at)}
                      {entry.created_by_name ? ` · ${entry.created_by_name}` : ''}
                      {entry.note ? ` · ${entry.note}` : ''}
                      {voided ? ` · ${t('voided')}: ${entry.void_reason ?? ''}` : ''}
                    </p>
                  </div>
                  <span
                    className={`tabular-nums font-semibold ${negative ? 'text-red-600' : 'text-foreground'}`}
                  >
                    {negative ? '−' : '+'}
                    {money(entry.amount_minor)}
                  </span>
                  {!voided && canManage && (!entry.expense_id || canReverse) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setVoiding(entry);
                        setVoidReason('');
                      }}
                      data-testid="payroll-entry-void"
                    >
                      {t('voidEntry')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
