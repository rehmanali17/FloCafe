'use client';

import { useTranslations } from 'use-intl';
import type { EventStatus } from '@shared/events';

const TONES: Record<EventStatus, string> = {
  inquiry: 'bg-muted text-muted-foreground',
  confirmed: 'bg-brand/10 text-brand dark:text-indigo-300',
  completed: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  cancelled: 'bg-destructive/10 text-destructive',
};

export function useEventStatusLabel() {
  const t = useTranslations('events');
  return (status: EventStatus) =>
    status === 'inquiry'
      ? t('statusInquiry')
      : status === 'confirmed'
        ? t('statusConfirmed')
        : status === 'completed'
          ? t('statusCompleted')
          : t('statusCancelled');
}

export function EventStatusBadge({ status }: { status: EventStatus }) {
  const label = useEventStatusLabel();
  return (
    <span
      className={`inline-flex shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold ${TONES[status]}`}
      data-testid="event-status"
    >
      {label(status)}
    </span>
  );
}

/** A completed event whose balance is still due. */
export function PartiallyPaidBadge({
  event,
}: {
  event: { status: EventStatus; balance_minor: number };
}) {
  const t = useTranslations('events');
  if (event.status !== 'completed' || event.balance_minor <= 0) return null;
  return (
    <span
      className="inline-flex shrink-0 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-300"
      data-testid="event-partially-paid"
    >
      {t('partiallyPaid')}
    </span>
  );
}
