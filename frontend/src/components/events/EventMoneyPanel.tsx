'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2, Plus } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { extractApiErrorMessage } from '@/lib/api-error';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { createPaymentIdempotencyKey } from '@/lib/payment-idempotency';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';
import type { EventPaymentMethod, EventRecord } from '@shared/events';

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

interface Props {
  event: EventRecord;
  canManage: boolean;
  onChanged: (event: EventRecord) => void;
}

type Method = { key: string; method: EventPaymentMethod; id: number | null; name: string };

/** Money in (payments, each a POS sale) and money out (expenses linked as costs) for an event. */
export default function EventMoneyPanel({ event, canManage, onChanged }: Props) {
  const t = useTranslations('events');
  const tPos = useTranslations('pos');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const { formatDate } = useFormatDate();
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const canTakePayment = canManage && tenantCan(currentTenant, 'payments.take');
  const canAddCost = canManage && tenantCan(currentTenant, 'expenses.manage');
  const factor = getCurrencyMinorUnitFactor(event.currency_code);
  const money = (minor: number) => fmt(minor / factor);

  const [paying, setPaying] = useState(false);
  const [methodKey, setMethodKey] = useState('cash');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [paymentKey, setPaymentKey] = useState(() => createPaymentIdempotencyKey());
  const [addingCost, setAddingCost] = useState(false);
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [costCategory, setCostCategory] = useState('');
  const [costDescription, setCostDescription] = useState('');
  const [costAmount, setCostAmount] = useState('');
  const [busy, setBusy] = useState(false);

  const [customMethods, setCustomMethods] = useState<Method[]>([]);
  const methods: Method[] = [
    { key: 'cash', method: 'cash', id: null, name: tPos('methodCash') },
    { key: 'card', method: 'card', id: null, name: tPos('methodCard') },
    ...customMethods,
  ];
  useEffect(() => {
    if (!paying) return;
    api
      .get('/payment-methods')
      .then(({ data }) =>
        setCustomMethods(
          (
            (data.payment_methods ?? []) as {
              id: number;
              name: string;
              is_active: boolean | number;
            }[]
          )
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
  }, [paying]);

  useEffect(() => {
    if (!addingCost) return;
    api
      .get('/expenses/categories')
      .then(({ data }) => setCategories(data.categories ?? []))
      .catch(() => undefined);
  }, [addingCost]);

  const openPayment = () => {
    setAmount(String(Math.max(0, event.balance_minor) / factor));
    setReference('');
    setNote('');
    setPaymentKey(createPaymentIdempotencyKey());
    setPaying(true);
  };

  const submitPayment = async () => {
    const tender = methods.find((m) => m.key === methodKey) ?? methods[0];
    setBusy(true);
    try {
      const { data } = await api.post(
        `/events/${event.id}/payments`,
        {
          amount_minor: Math.round(Number(amount) * factor),
          method: tender.method,
          ...(tender.id === null ? {} : { payment_method_id: tender.id }),
          ...(reference.trim() ? { transaction_id: reference.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
        { headers: { 'Idempotency-Key': paymentKey } },
      );
      toast.success(t('paymentTaken'));
      setPaying(false);
      onChanged(data.event);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('paymentFailed')));
    } finally {
      setBusy(false);
    }
  };

  const submitCost = async () => {
    setBusy(true);
    try {
      const { data: context } = await api.get('/expenses/context');
      await api.post(
        '/expenses',
        {
          category_id: costCategory,
          description: costDescription.trim(),
          amount_minor: Math.round(Number(costAmount) * factor),
          incurred_on: context.business_date,
          event_id: event.id,
        },
        { headers: { 'Idempotency-Key': createPaymentIdempotencyKey() } },
      );
      const { data } = await api.get(`/events/${event.id}`);
      setAddingCost(false);
      setCostDescription('');
      setCostAmount('');
      onChanged(data.event);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    } finally {
      setBusy(false);
    }
  };

  const amountMinor = Math.round(Number(amount) * factor);
  const paymentValid =
    Number.isFinite(amountMinor) && amountMinor > 0 && amountMinor <= event.balance_minor;

  return (
    <div className="space-y-5">
      <section data-testid="event-payments">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="me-auto font-semibold text-foreground">{t('payments')}</h3>
          {canTakePayment && event.balance_minor > 0 && !paying && (
            <Button size="sm" onClick={openPayment} data-testid="event-take-payment">
              <Plus size={14} className="me-1" /> {t('takePayment')}
            </Button>
          )}
        </div>
        {paying && (
          <div className="mb-3 space-y-2 rounded-lg border border-border bg-muted/30 p-3">
            <div className="grid grid-cols-2 gap-2">
              <label>
                <span className="mb-1 block text-xs text-muted-foreground">
                  {t('amount')} ({event.currency_code})
                </span>
                <input
                  className={FIELD}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  data-testid="event-payment-amount"
                />
              </label>
              <label>
                <span className="mb-1 block text-xs text-muted-foreground">{t('method')}</span>
                <select
                  className={FIELD}
                  value={methodKey}
                  onChange={(e) => setMethodKey(e.target.value)}
                  data-testid="event-payment-method"
                >
                  {methods.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              {methodKey !== 'cash' && (
                <label>
                  <span className="mb-1 block text-xs text-muted-foreground">{t('reference')}</span>
                  <input
                    className={FIELD}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    data-testid="event-payment-reference"
                  />
                </label>
              )}
              <label className={methodKey === 'cash' ? 'col-span-2' : undefined}>
                <span className="mb-1 block text-xs text-muted-foreground">{t('paymentNote')}</span>
                <input
                  className={FIELD}
                  value={note}
                  maxLength={200}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">{t('paymentHint')}</p>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => setPaying(false)} disabled={busy}>
                {tCommon('cancel')}
              </Button>
              <Button
                size="sm"
                onClick={() => void submitPayment()}
                disabled={!paymentValid || busy}
                data-testid="event-payment-submit"
              >
                {busy && <Loader2 size={14} className="animate-spin" />}
                {t('recordPayment', {
                  amount: money(Number.isFinite(amountMinor) ? amountMinor : 0),
                })}
              </Button>
            </div>
          </div>
        )}
        {event.payments.length === 0 ? (
          <p className="text-muted-foreground">{t('noPayments')}</p>
        ) : (
          <ul className="divide-y divide-border">
            {event.payments.map((payment) => (
              <li
                key={payment.id}
                className="flex items-start gap-2 py-1.5"
                data-testid="event-payment-row"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {payment.kind === 'advance' ? t('kindAdvance') : t('kindPayment')} ·{' '}
                    {payment.method_name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDate(payment.created_at)}
                    {payment.order_number ? ` · #${payment.order_number}` : ''}
                    {payment.note ? ` · ${payment.note}` : ''}
                  </p>
                </div>
                <span className="text-end tabular-nums">
                  {money(payment.net_minor)}
                  {payment.net_minor < payment.amount_minor && (
                    <span className="block text-xs text-muted-foreground line-through">
                      {money(payment.amount_minor)}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section data-testid="event-costs">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="me-auto font-semibold text-foreground">{t('costs')}</h3>
          {canAddCost && !addingCost && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setAddingCost(true)}
              data-testid="event-add-cost"
            >
              <Plus size={14} className="me-1" /> {t('addCost')}
            </Button>
          )}
        </div>
        {addingCost && (
          <div className="mb-3 space-y-2 rounded-lg border border-border bg-muted/30 p-3">
            <select
              className={FIELD}
              value={costCategory}
              aria-label={t('costCategory')}
              onChange={(e) => setCostCategory(e.target.value)}
            >
              <option value="">{t('costCategory')}</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
            <input
              className={FIELD}
              placeholder={t('costDescription')}
              value={costDescription}
              maxLength={200}
              onChange={(e) => setCostDescription(e.target.value)}
            />
            <input
              className={FIELD}
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              placeholder={`${t('amount')} (${event.currency_code})`}
              value={costAmount}
              onChange={(e) => setCostAmount(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">{t('costHint')}</p>
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setAddingCost(false)}
                disabled={busy}
              >
                {tCommon('cancel')}
              </Button>
              <Button
                size="sm"
                onClick={() => void submitCost()}
                disabled={
                  !costCategory || !costDescription.trim() || !(Number(costAmount) > 0) || busy
                }
              >
                {t('addCost')}
              </Button>
            </div>
          </div>
        )}
        {event.costs.length === 0 ? (
          <p className="text-muted-foreground">{t('noCosts')}</p>
        ) : (
          <ul className="divide-y divide-border">
            {event.costs.map((cost) => (
              <li key={cost.expense_id} className="flex items-start gap-2 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{cost.description}</p>
                  <p className="text-xs text-muted-foreground">
                    {cost.category_name}
                    {cost.payee ? ` · ${cost.payee}` : ''} · {cost.incurred_on}
                  </p>
                </div>
                <span className="tabular-nums">{money(cost.amount_minor)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
