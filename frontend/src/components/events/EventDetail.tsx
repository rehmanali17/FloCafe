'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { CalendarCheck, ChefHat, FileText, Pencil, X } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { extractApiErrorMessage } from '@/lib/api-error';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';
import { useConfirm } from '@/hooks/use-confirm';
import { buildEventDocHtml } from '@/lib/printer/event-print';
import { printMenuInBrowser, reservePrintGesture } from '@/lib/printer/menu-web-print';
import type { EventRecord, EventStatus } from '@shared/events';
import EventMoneyPanel from './EventMoneyPanel';
import { EventStatusBadge, PartiallyPaidBadge } from './EventStatusBadge';

interface EventDetailProps {
  event: EventRecord;
  onClose: () => void;
  onEdit: () => void;
  onChanged: (event: EventRecord) => void;
}

/** One event: what was quoted, who is working it, the money in and out, and its documents. */
export default function EventDetail({ event, onClose, onEdit, onChanged }: EventDetailProps) {
  const t = useTranslations('events');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const { formatDate } = useFormatDate();
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const canManage = tenantCan(currentTenant, 'events.manage');
  const factor = getCurrencyMinorUnitFactor(event.currency_code);
  const money = (minor: number) => fmt(minor / factor);
  const { confirm, ConfirmDialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');

  const setStatus = async (status: EventStatus, cancelReason?: string) => {
    setBusy(true);
    try {
      const { data } = await api.post(`/events/${event.id}/status`, {
        status,
        ...(cancelReason ? { reason: cancelReason } : {}),
      });
      onChanged(data.event);
      setCancelling(false);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    } finally {
      setBusy(false);
    }
  };

  // Completing with money still due is allowed, but only once the operator has seen how much.
  const complete = async () => {
    if (event.balance_minor > 0) {
      const accepted = await confirm(
        t('completeWithBalance', { amount: money(event.balance_minor) }),
        { title: t('markCompleted'), confirmLabel: t('markCompleted') },
      );
      if (!accepted) return;
    }
    await setStatus('completed');
  };

  const quantityText = (quantity: number, unit: string | null) =>
    `${Number(quantity.toFixed(3))}${unit ? ` ${unit}` : ''}`;
  const when = `${formatDate(`${event.event_date} 12:00:00`)}${event.start_time ? ` · ${event.start_time}` : ''}`;
  const meta = [
    { label: t('eventNumber'), value: event.event_number },
    { label: t('eventTitle'), value: event.title },
    { label: t('occasion'), value: event.occasion ?? '' },
    { label: t('date'), value: when },
    { label: t('venue'), value: event.venue ?? '' },
    { label: t('guests'), value: String(event.guest_count) },
    { label: t('contactName'), value: event.contact_name },
    { label: t('contactPhone'), value: event.contact_phone ?? '' },
  ];

  const print = async (kind: 'quote' | 'invoice' | 'prep') => {
    const target = reservePrintGesture();
    try {
      const { data } = await api.get(`/events/${event.id}/document`);
      const doc = data.event as EventRecord;
      const title =
        kind === 'prep' ? t('prepSheet') : kind === 'invoice' ? t('invoice') : t('quotation');
      const html =
        kind === 'prep'
          ? buildEventDocHtml({
              title,
              business: data.business,
              meta,
              columns: { name: t('lineName'), quantity: t('quantity') },
              lines: doc.lines
                .filter((line) => line.kind !== 'charge')
                .map((line) => ({
                  name: line.name,
                  quantity: quantityText(line.quantity, line.unit),
                })),
              sections: [
                { heading: t('kitchenNotes'), rows: doc.kitchen_notes ? [doc.kitchen_notes] : [] },
                {
                  heading: t('staff'),
                  rows: doc.staff.map((m) =>
                    [m.name, m.role || m.job_title].filter(Boolean).join(' · '),
                  ),
                },
              ],
            })
          : buildEventDocHtml({
              title,
              business: data.business,
              meta,
              columns: {
                name: t('lineName'),
                quantity: t('quantity'),
                unitPrice: t('unitPrice'),
                total: t('total'),
              },
              lines: doc.lines.map((line) => ({
                name: line.name,
                quantity: quantityText(line.quantity, line.unit),
                unitPrice: money(line.unit_price_minor),
                total: money(line.total_minor),
              })),
              totals: [
                { label: t('subtotal'), amount: money(doc.subtotal_minor) },
                ...(doc.discount_minor > 0
                  ? [{ label: t('discount'), amount: `−${money(doc.discount_minor)}` }]
                  : []),
                { label: t('total'), amount: money(doc.total_minor), strong: kind === 'quote' },
                ...(kind === 'invoice'
                  ? [
                      { label: t('received'), amount: money(doc.received_minor) },
                      { label: t('balanceDue'), amount: money(doc.balance_minor), strong: true },
                    ]
                  : []),
              ],
              sections: [
                {
                  heading: t('payments'),
                  rows:
                    kind === 'invoice'
                      ? doc.payments.map(
                          (p) =>
                            `${formatDate(p.created_at)} · ${p.kind === 'advance' ? t('kindAdvance') : t('kindPayment')} · ${p.method_name} · ${money(p.net_minor)}`,
                        )
                      : [],
                },
                { heading: t('notes'), rows: doc.notes ? [doc.notes] : [] },
              ],
              footer: t('thankYou'),
            });
      printMenuInBrowser(html, target);
    } catch (error) {
      if (target && !target.closed) target.close();
      toast.error(extractApiErrorMessage(error, t('loadFailed')));
    }
  };

  const open = event.status !== 'cancelled';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="event-detail-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      data-testid="event-detail"
    >
      <div className="flex max-h-[94vh] w-full max-w-4xl flex-col rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-start gap-3 border-b border-border p-5">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-muted-foreground">{event.event_number}</p>
            <h2 id="event-detail-title" className="truncate text-lg font-bold text-foreground">
              {event.title}
            </h2>
            <p className="text-sm text-muted-foreground">
              {when}
              {event.venue ? ` · ${event.venue}` : ''} ·{' '}
              {t('guestsCount', { count: event.guest_count })}
            </p>
          </div>
          <EventStatusBadge status={event.status} />
          <PartiallyPaidBadge event={event} />
          <button
            onClick={onClose}
            aria-label={tCommon('close')}
            className="touch-target rounded-full text-muted-foreground hover:text-foreground"
          >
            <X size={20} />
          </button>
        </div>

        <div className="flex flex-wrap gap-2 border-b border-border px-5 py-3">
          {canManage && open && event.status !== 'completed' && (
            <Button size="sm" variant="outline" onClick={onEdit} data-testid="event-edit">
              <Pencil size={14} className="me-1" /> {tCommon('edit')}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void print('quote')}>
            <FileText size={14} className="me-1" /> {t('printQuote')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void print('invoice')}>
            <FileText size={14} className="me-1" /> {t('printInvoice')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void print('prep')}
            data-testid="event-print-prep"
          >
            <ChefHat size={14} className="me-1" /> {t('printPrepSheet')}
          </Button>
          {canManage && event.status === 'inquiry' && (
            <Button size="sm" onClick={() => void setStatus('confirmed')} disabled={busy}>
              <CalendarCheck size={14} className="me-1" /> {t('confirmBooking')}
            </Button>
          )}
          {canManage && event.status === 'confirmed' && (
            <Button
              size="sm"
              onClick={() => void complete()}
              disabled={busy}
              data-testid="event-complete"
            >
              <CalendarCheck size={14} className="me-1" /> {t('markCompleted')}
            </Button>
          )}
          {canManage && open && event.status !== 'completed' && (
            <Button
              size="sm"
              variant="ghost"
              className="ms-auto text-destructive"
              onClick={() => setCancelling((value) => !value)}
            >
              {t('cancelEvent')}
            </Button>
          )}
        </div>
        {cancelling && (
          <div className="flex gap-2 border-b border-border bg-muted/40 px-5 py-3">
            <input
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm"
              placeholder={t('cancelReason')}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <Button
              size="sm"
              variant="destructive"
              disabled={!reason.trim() || busy}
              onClick={() => void setStatus('cancelled', reason.trim())}
            >
              {t('cancelEvent')}
            </Button>
          </div>
        )}

        <div className="grid flex-1 gap-5 overflow-y-auto p-5 text-sm lg:grid-cols-5">
          <div className="space-y-4 lg:col-span-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
              <dt className="text-muted-foreground">{t('contactName')}</dt>
              <dd>
                {event.contact_name}
                {event.contact_phone ? ` · ${event.contact_phone}` : ''}
              </dd>
              {event.occasion && (
                <>
                  <dt className="text-muted-foreground">{t('occasion')}</dt>
                  <dd>{event.occasion}</dd>
                </>
              )}
              {event.cancel_reason && (
                <>
                  <dt className="text-muted-foreground">{t('cancelReason')}</dt>
                  <dd>{event.cancel_reason}</dd>
                </>
              )}
            </dl>
            <table className="w-full">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="py-1.5 text-start font-medium">{t('lineName')}</th>
                  <th className="py-1.5 text-end font-medium">{t('quantity')}</th>
                  <th className="py-1.5 text-end font-medium">{t('total')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {event.lines.map((line) => (
                  <tr key={line.id}>
                    <td className="py-1.5">{line.name}</td>
                    <td className="py-1.5 text-end tabular-nums">
                      {quantityText(line.quantity, line.unit)}
                    </td>
                    <td className="py-1.5 text-end tabular-nums">{money(line.total_minor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <dl
              className="ms-auto grid max-w-xs grid-cols-2 gap-x-4 gap-y-1 tabular-nums"
              data-testid="event-totals"
            >
              <dt className="text-muted-foreground">{t('subtotal')}</dt>
              <dd className="text-end">{money(event.subtotal_minor)}</dd>
              {event.discount_minor > 0 && (
                <>
                  <dt className="text-muted-foreground">{t('discount')}</dt>
                  <dd className="text-end">−{money(event.discount_minor)}</dd>
                </>
              )}
              <dt className="font-semibold">{t('total')}</dt>
              <dd className="text-end font-semibold">{money(event.total_minor)}</dd>
              <dt className="text-muted-foreground">{t('received')}</dt>
              <dd className="text-end">{money(event.received_minor)}</dd>
              <dt className="font-semibold">{t('balance')}</dt>
              <dd className="text-end font-semibold" data-testid="event-balance">
                {money(event.balance_minor)}
              </dd>
              <dt className="text-muted-foreground">{t('costs')}</dt>
              <dd className="text-end">{money(event.costs_minor)}</dd>
              <dt className="text-muted-foreground">{t('profit')}</dt>
              <dd className="text-end" data-testid="event-profit">
                {money(event.profit_minor)}
              </dd>
            </dl>
            <section>
              <h3 className="mb-1 font-semibold text-foreground">{t('staff')}</h3>
              {event.staff.length === 0 ? (
                <p className="text-muted-foreground">{t('noStaff')}</p>
              ) : (
                <ul className="space-y-0.5">
                  {event.staff.map((member) => (
                    <li key={member.employee_id}>
                      {member.name}
                      <span className="text-muted-foreground">
                        {[member.role || member.job_title, member.phone].filter(Boolean).length
                          ? ` · ${[member.role || member.job_title, member.phone].filter(Boolean).join(' · ')}`
                          : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {(event.notes || event.kitchen_notes) && (
              <section className="space-y-1">
                {event.notes && <p className="whitespace-pre-line">{event.notes}</p>}
                {event.kitchen_notes && (
                  <p className="whitespace-pre-line text-muted-foreground">
                    <span className="font-medium text-foreground">{t('kitchenNotes')}: </span>
                    {event.kitchen_notes}
                  </p>
                )}
              </section>
            )}
          </div>
          <div className="lg:col-span-2">
            <EventMoneyPanel event={event} canManage={canManage && open} onChanged={onChanged} />
          </div>
        </div>
      </div>
      {ConfirmDialog}
    </div>
  );
}
