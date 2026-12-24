'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { MapPin, Plus, Users } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import EventEditor from '@/components/events/EventEditor';
import EventDetail from '@/components/events/EventDetail';
import {
  EventStatusBadge,
  PartiallyPaidBadge,
  useEventStatusLabel,
} from '@/components/events/EventStatusBadge';
import { EVENT_STATUSES, type EventRecord, type EventSummary } from '@shared/events';

type View = 'upcoming' | 'month';

function todayIn(timeZone: string | undefined): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || undefined }).format(new Date());
}

function monthRange(month: string): { from: string; to: string } {
  const [year, mon] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

export default function EventsPage() {
  const t = useTranslations('events');
  const tNav = useTranslations('nav');
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const fmt = useFormatCurrency();
  const { formatDate } = useFormatDate();
  const statusLabel = useEventStatusLabel();
  const canManage = tenantCan(currentTenant, 'events.manage');
  const today = todayIn(currentTenant?.timezone);
  const [view, setView] = useState<View>('upcoming');
  const [month, setMonth] = useState(today.slice(0, 7));
  const [status, setStatus] = useState('');
  const [events, setEvents] = useState<EventSummary[] | null>(null);
  const [denied, setDenied] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [editing, setEditing] = useState<EventRecord | 'new' | null>(null);
  const [detail, setDetail] = useState<EventRecord | null>(null);
  const refresh = useCallback(() => setRefreshKey((key) => key + 1), []);
  const currency = currentTenant?.currency ?? '';

  useEffect(() => {
    let active = true;
    const range = view === 'upcoming' ? { from: today } : monthRange(month);
    api
      .get('/events', { params: { ...range, ...(status ? { status } : {}) } })
      .then(({ data }) => {
        if (!active) return;
        const rows = (data.events ?? []) as EventSummary[];
        // Upcoming hides cancelled bookings unless they are asked for.
        setEvents(
          view === 'upcoming' && !status ? rows.filter((e) => e.status !== 'cancelled') : rows,
        );
      })
      .catch((error) => {
        if (!active) return;
        if (error?.response?.status === 403) setDenied(true);
        else toast.error(t('loadFailed'));
      });
    return () => {
      active = false;
    };
  }, [view, month, status, today, refreshKey, t]);

  const groups = useMemo(() => {
    const byDate = new Map<string, EventSummary[]>();
    for (const event of events ?? []) {
      byDate.set(event.event_date, [...(byDate.get(event.event_date) ?? []), event]);
    }
    return Array.from(byDate.entries());
  }, [events]);

  const totals = useMemo(() => {
    const live = (events ?? []).filter((e) => e.status !== 'cancelled');
    return {
      count: live.length,
      guests: live.reduce((sum, e) => sum + e.guest_count, 0),
      total: live.reduce((sum, e) => sum + e.total_minor, 0),
      due: live.reduce((sum, e) => sum + Math.max(0, e.balance_minor), 0),
    };
  }, [events]);

  const money = (minor: number, code = currency) =>
    fmt(minor / getCurrencyMinorUnitFactor(code || currency));

  const openDetail = async (id: string) => {
    try {
      const { data } = await api.get(`/events/${id}`);
      setDetail(data.event);
    } catch {
      toast.error(t('loadFailed'));
    }
  };

  if (denied) {
    return (
      <div className="flex h-full items-center justify-center" data-testid="events-page">
        <p className="text-lg font-semibold">{t('permissionDenied')}</p>
      </div>
    );
  }

  return (
    <div className="dashboard-scroll-shell flex h-full min-h-0 flex-col" data-testid="events-page">
      <div className="mb-4 flex shrink-0 flex-wrap items-center gap-3">
        <h1 className="me-auto text-2xl font-bold text-foreground">{tNav('events')}</h1>
        <div className="inline-flex rounded-lg border border-border bg-card p-0.5 text-sm">
          {(['upcoming', 'month'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={view === option}
              onClick={() => setView(option)}
              className={`rounded-md px-3 py-1.5 font-medium ${
                view === option
                  ? 'bg-brand text-white'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {option === 'upcoming' ? t('upcoming') : t('byMonth')}
            </button>
          ))}
        </div>
        {view === 'month' && (
          <input
            type="month"
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            aria-label={t('byMonth')}
            className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
          />
        )}
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          aria-label={t('status')}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
          data-testid="events-status-filter"
        >
          <option value="">{t('anyStatus')}</option>
          {EVENT_STATUSES.map((value) => (
            <option key={value} value={value}>
              {statusLabel(value)}
            </option>
          ))}
        </select>
        {canManage && (
          <Button onClick={() => setEditing('new')} data-testid="events-new">
            <Plus size={16} className="me-1" /> {t('newEvent')}
          </Button>
        )}
      </div>

      <div className="mb-4 grid shrink-0 grid-cols-2 gap-3 md:grid-cols-4">
        {[
          { label: t('eventsCount'), value: String(totals.count) },
          { label: t('guests'), value: String(totals.guests) },
          { label: t('booked'), value: money(totals.total) },
          { label: t('balanceDue'), value: money(totals.due) },
        ].map((card) => (
          <div key={card.label} className="rounded-xl border border-border bg-card p-3">
            <p className="text-xs text-muted-foreground">{card.label}</p>
            <p className="text-lg font-bold tabular-nums text-foreground">{card.value}</p>
          </div>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {events && groups.length === 0 && (
          <p className="rounded-xl border border-dashed border-border p-10 text-center text-muted-foreground">
            {t('empty')}
          </p>
        )}
        <div className="space-y-5">
          {groups.map(([date, rows]) => (
            <section key={date}>
              <h2 className="mb-2 text-sm font-semibold text-muted-foreground">
                {formatDate(`${date} 12:00:00`, { weekday: 'long' })}
                {date === today ? ` · ${t('today')}` : ''}
              </h2>
              <ul className="space-y-2">
                {rows.map((event) => (
                  <li key={event.id}>
                    <button
                      type="button"
                      onClick={() => void openDetail(event.id)}
                      className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-border bg-card p-4 text-start transition-colors hover:bg-muted"
                      data-testid="event-row"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="flex items-center gap-2 font-semibold text-foreground">
                          <span className="truncate">{event.title}</span>
                          <EventStatusBadge status={event.status} />
                          <PartiallyPaidBadge event={event} />
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                          <span>{event.event_number}</span>
                          {event.start_time && <span>{event.start_time}</span>}
                          {event.occasion && <span>{event.occasion}</span>}
                          <span className="inline-flex items-center gap-1">
                            <Users size={12} /> {event.guest_count}
                          </span>
                          {event.venue && (
                            <span className="inline-flex items-center gap-1">
                              <MapPin size={12} /> {event.venue}
                            </span>
                          )}
                          <span>{event.contact_name}</span>
                        </p>
                      </div>
                      <div className="text-end text-sm tabular-nums">
                        <p className="font-semibold">
                          {money(event.total_minor, event.currency_code)}
                        </p>
                        <p
                          className={
                            event.balance_minor > 0
                              ? 'text-xs font-medium text-amber-700 dark:text-amber-300'
                              : 'text-xs text-muted-foreground'
                          }
                        >
                          {event.balance_minor > 0
                            ? t('dueAmount', {
                                amount: money(event.balance_minor, event.currency_code),
                              })
                            : t('paidInFull')}
                        </p>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>

      {editing && (
        <EventEditor
          event={editing === 'new' ? null : editing}
          currencyCode={currency}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            setDetail(saved);
            refresh();
          }}
        />
      )}
      {detail && !editing && (
        <EventDetail
          event={detail}
          onClose={() => setDetail(null)}
          onEdit={() => setEditing(detail)}
          onChanged={(changed) => {
            setDetail(changed);
            refresh();
          }}
        />
      )}
    </div>
  );
}
