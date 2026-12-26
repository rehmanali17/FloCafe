'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2 } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { extractApiErrorMessage } from '@/lib/api-error';
import { getCountryByCode, getCurrencyMinorUnitFactor } from '@/lib/countries';
import { createPaymentIdempotencyKey } from '@/lib/payment-idempotency';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

type BillStatus = 'unpaid' | 'partly_repaid' | 'repaid' | 'refunded';

interface PayLaterBill {
  bill_id: number;
  bill_number: string;
  order_number: string | null;
  taken_at: string;
  charged_minor: number;
  refunded_minor: number;
  repaid_minor: number;
  outstanding_minor: number;
  status: BillStatus;
}

interface Repayment {
  id: string;
  amount_minor: number;
  method: string;
  method_name: string;
  note: string | null;
  created_by_name: string | null;
  created_at: string;
  voided_at: string | null;
  void_reason: string | null;
}

interface Account {
  charged_minor: number;
  repaid_minor: number;
  outstanding_minor: number;
  bills: PayLaterBill[];
  repayments: Repayment[];
}

type Method = { key: string; method: 'cash' | 'card' | 'custom'; id: number | null; name: string };

const STATUS_CLASS: Record<BillStatus, string> = {
  unpaid: 'bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300',
  partly_repaid: 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  repaid: 'bg-green-100 text-green-700 dark:bg-green-950/40 dark:text-green-300',
  refunded: 'bg-muted text-muted-foreground',
};

interface Props {
  customer: { id: string; name: string };
  onClose: () => void;
  onChanged: () => void;
}

/** A customer's Pay later bills, what they paid back, and a form to record a repayment. */
export default function PayLaterDialog({ customer, onClose, onChanged }: Props) {
  const t = useTranslations('payLater');
  const tPos = useTranslations('pos');
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tExpenses = useTranslations('expenses');
  const tEvents = useTranslations('events');
  const tSettings = useTranslations('settings');
  const statusLabel: Record<BillStatus, string> = {
    unpaid: tOrders('unpaidBadge'),
    partly_repaid: t('statusPartlyRepaid'),
    repaid: t('statusRepaid'),
    refunded: tOrders('refunded'),
  };
  const fmt = useFormatCurrency();
  const { formatDate } = useFormatDate();
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const canRepay = tenantCan(currentTenant, 'payments.take');
  const canVoid = tenantCan(currentTenant, 'refunds.initiate');
  const currencyCode =
    currentTenant?.currency ||
    (currentTenant?.country ? getCountryByCode(currentTenant.country)?.currency : undefined) ||
    'INR';
  const factor = getCurrencyMinorUnitFactor(currencyCode);
  const money = (minor: number) => fmt(minor / factor);

  const [account, setAccount] = useState<Account | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [customMethods, setCustomMethods] = useState<Method[]>([]);
  const [methodKey, setMethodKey] = useState('cash');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [requestKey, setRequestKey] = useState(() => createPaymentIdempotencyKey());
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [busy, setBusy] = useState(false);

  const methods: Method[] = [
    { key: 'cash', method: 'cash', id: null, name: tPos('methodCash') },
    { key: 'card', method: 'card', id: null, name: tPos('methodCard') },
    ...customMethods,
  ];

  const load = useCallback(() => {
    api
      .get(`/pay-later/customers/${encodeURIComponent(customer.id)}`)
      .then(({ data }) => {
        setAccount(data.account);
        setLoadFailed(false);
      })
      .catch(() => setLoadFailed(true));
  }, [customer.id]);

  useEffect(() => {
    load();
    api
      .get('/payment-methods')
      .then(({ data }) =>
        setCustomMethods(
          ((data.payment_methods ?? []) as { id: number; name: string; is_active: unknown }[])
            .filter((m) => Boolean(m.is_active))
            .map((m) => ({
              key: `custom-${m.id}`,
              method: 'custom' as const,
              id: m.id,
              name: m.name,
            })),
        ),
      )
      .catch(() => undefined);
  }, [load]);

  const applyAccount = (next: Account) => {
    setAccount(next);
    onChanged();
  };

  const amountMinor = Math.round(Number(amount) * factor);
  const outstanding = account?.outstanding_minor ?? 0;
  const amountValid = Number.isFinite(amountMinor) && amountMinor > 0 && amountMinor <= outstanding;

  const submitRepayment = async () => {
    const tender = methods.find((m) => m.key === methodKey) ?? methods[0];
    setBusy(true);
    try {
      const { data } = await api.post(
        `/pay-later/customers/${encodeURIComponent(customer.id)}/repayments`,
        {
          amount_minor: amountMinor,
          method: tender.method,
          ...(tender.id === null ? {} : { payment_method_id: tender.id }),
          ...(note.trim() ? { note: note.trim() } : {}),
          request_key: requestKey,
        },
      );
      toast.success(t('repaymentRecorded'));
      setAmount('');
      setNote('');
      setRequestKey(createPaymentIdempotencyKey());
      applyAccount(data.account);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('repaymentFailed')));
    } finally {
      setBusy(false);
    }
  };

  const submitVoid = async (id: string) => {
    setBusy(true);
    try {
      const { data } = await api.post(`/pay-later/repayments/${encodeURIComponent(id)}/void`, {
        reason: voidReason.trim(),
      });
      toast.success(t('repaymentVoided'));
      setVoidingId(null);
      setVoidReason('');
      applyAccount(data.account);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('voidFailed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="pay-later-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title', { name: customer.name })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <div className="flex items-center gap-2 text-sm text-destructive">
            {t('loadFailed')}
            <Button size="sm" variant="outline" onClick={load}>
              {tSettings('retry')}
            </Button>
          </div>
        ) : !account ? (
          <Loader2 className="mx-auto animate-spin text-muted-foreground" />
        ) : (
          <div className="space-y-5">
            <dl className="grid grid-cols-3 gap-3 text-sm">
              <div className="rounded-lg border border-border p-3">
                <dt className="text-xs text-muted-foreground">{t('owed')}</dt>
                <dd
                  className="text-lg font-semibold tabular-nums text-foreground"
                  data-testid="pay-later-owed"
                >
                  {money(account.outstanding_minor)}
                </dd>
              </div>
              <div className="rounded-lg border border-border p-3">
                <dt className="text-xs text-muted-foreground">{t('taken')}</dt>
                <dd className="font-medium tabular-nums">{money(account.charged_minor)}</dd>
              </div>
              <div className="rounded-lg border border-border p-3">
                <dt className="text-xs text-muted-foreground">{t('repaid')}</dt>
                <dd className="font-medium tabular-nums">{money(account.repaid_minor)}</dd>
              </div>
            </dl>

            {canRepay && account.outstanding_minor > 0 && (
              <section className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                <h3 className="text-sm font-semibold">{t('recordRepayment')}</h3>
                <div className="grid grid-cols-2 gap-2">
                  <label>
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {tCommon('amount')} ({currencyCode})
                    </span>
                    <input
                      className={FIELD}
                      type="number"
                      min="0"
                      step="any"
                      inputMode="decimal"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      data-testid="pay-later-amount"
                    />
                  </label>
                  <label>
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {tExpenses('method')}
                    </span>
                    <select
                      className={FIELD}
                      value={methodKey}
                      onChange={(e) => setMethodKey(e.target.value)}
                    >
                      {methods.map((m) => (
                        <option key={m.key} value={m.key}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="col-span-2">
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {tEvents('paymentNote')}
                    </span>
                    <input
                      className={FIELD}
                      value={note}
                      maxLength={200}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </label>
                </div>
                <p className="text-xs text-muted-foreground">{t('repaymentHint')}</p>
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setAmount(String(account.outstanding_minor / factor))}
                    disabled={busy}
                  >
                    {t('fullAmount')}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => void submitRepayment()}
                    disabled={!amountValid || busy}
                    data-testid="pay-later-submit"
                  >
                    {busy && <Loader2 size={14} className="animate-spin" />}
                    {t('recordAmount', { amount: money(amountValid ? amountMinor : 0) })}
                  </Button>
                </div>
              </section>
            )}

            <section>
              <h3 className="mb-2 text-sm font-semibold">{t('bills')}</h3>
              {account.bills.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('noBills')}</p>
              ) : (
                <table className="w-full text-sm" data-testid="pay-later-bills">
                  <thead className="text-xs text-muted-foreground">
                    <tr>
                      <th className="py-1 text-start font-medium">{tEvents('date')}</th>
                      <th className="py-1 text-start font-medium">{t('bill')}</th>
                      <th className="py-1 text-end font-medium">{t('taken')}</th>
                      <th className="py-1 text-end font-medium">{t('owed')}</th>
                      <th className="py-1 text-end font-medium">{tExpenses('status')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {account.bills.map((bill) => (
                      <tr key={bill.bill_id}>
                        <td className="py-2 whitespace-nowrap">{formatDate(bill.taken_at)}</td>
                        <td className="py-2">{bill.order_number ?? bill.bill_number}</td>
                        <td className="py-2 text-end tabular-nums">
                          {money(bill.charged_minor - bill.refunded_minor)}
                        </td>
                        <td className="py-2 text-end tabular-nums">
                          {money(bill.outstanding_minor)}
                        </td>
                        <td className="py-2 text-end">
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[bill.status]}`}
                          >
                            {statusLabel[bill.status]}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            <section>
              <h3 className="mb-2 text-sm font-semibold">{t('repayments')}</h3>
              {account.repayments.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('noRepayments')}</p>
              ) : (
                <ul className="divide-y divide-border text-sm" data-testid="pay-later-repayments">
                  {account.repayments.map((repayment) => (
                    <li key={repayment.id} className="py-2">
                      <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1">
                          <p
                            className={
                              repayment.voided_at ? 'line-through text-muted-foreground' : ''
                            }
                          >
                            {money(repayment.amount_minor)} ·{' '}
                            {repayment.method === 'cash'
                              ? tPos('methodCash')
                              : repayment.method === 'card'
                                ? tPos('methodCard')
                                : repayment.method_name}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {formatDate(repayment.created_at)}
                            {repayment.created_by_name ? ` · ${repayment.created_by_name}` : ''}
                            {repayment.note ? ` · ${repayment.note}` : ''}
                          </p>
                          {repayment.voided_at && (
                            <p className="text-xs text-destructive">
                              {t('voidedBecause', { reason: repayment.void_reason ?? '' })}
                            </p>
                          )}
                        </div>
                        {canVoid && !repayment.voided_at && voidingId !== repayment.id && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setVoidingId(repayment.id);
                              setVoidReason('');
                            }}
                          >
                            {t('void')}
                          </Button>
                        )}
                      </div>
                      {voidingId === repayment.id && (
                        <div className="mt-2 flex gap-2">
                          <input
                            className={FIELD}
                            placeholder={t('voidReason')}
                            aria-label={t('voidReason')}
                            value={voidReason}
                            maxLength={200}
                            onChange={(e) => setVoidReason(e.target.value)}
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setVoidingId(null)}
                            disabled={busy}
                          >
                            {tCommon('cancel')}
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => void submitVoid(repayment.id)}
                            disabled={!voidReason.trim() || busy}
                          >
                            {t('void')}
                          </Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
