'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2, X } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { extractApiErrorMessage } from '@/lib/api-error';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import {
  EVENT_FIELD_LIMITS,
  eventLineTotal,
  type EventLineKind,
  type EventRecord,
} from '@shared/events';
import type { PayrollEmployee } from '@shared/payroll';

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

interface DraftLine {
  key: string;
  kind: EventLineKind;
  name: string;
  product_id: string | null;
  quantity: string;
  unit: string;
  price: string;
}

interface MenuProduct {
  id: string;
  name: string;
  price: number;
}

interface EventEditorProps {
  event: EventRecord | null;
  currencyCode: string;
  onClose: () => void;
  onSaved: (event: EventRecord) => void;
}

let lineSeq = 0;
const newKey = () => `line-${++lineSeq}`;

/** Books or edits an event: details, the menu and charges it is quoted with, and its staff. */
export default function EventEditor({ event, currencyCode, onClose, onSaved }: EventEditorProps) {
  const t = useTranslations('events');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const factor = getCurrencyMinorUnitFactor(event?.currency_code || currencyCode);
  const [title, setTitle] = useState(event?.title ?? '');
  const [occasion, setOccasion] = useState(event?.occasion ?? '');
  const [date, setDate] = useState(event?.event_date ?? '');
  const [time, setTime] = useState(event?.start_time ?? '');
  const [venue, setVenue] = useState(event?.venue ?? '');
  const [guests, setGuests] = useState(event ? String(event.guest_count) : '');
  const [contactName, setContactName] = useState(event?.contact_name ?? '');
  const [contactPhone, setContactPhone] = useState(event?.contact_phone ?? '');
  const [discount, setDiscount] = useState(event ? String(event.discount_minor / factor) : '');
  const [notes, setNotes] = useState(event?.notes ?? '');
  const [kitchenNotes, setKitchenNotes] = useState(event?.kitchen_notes ?? '');
  const [lines, setLines] = useState<DraftLine[]>(
    () =>
      event?.lines.map((line) => ({
        key: newKey(),
        kind: line.kind,
        name: line.name,
        product_id: line.product_id,
        quantity: String(line.quantity),
        unit: line.unit ?? '',
        price: String(line.unit_price_minor / factor),
      })) ?? [],
  );
  const [staff, setStaff] = useState(
    () =>
      event?.staff.map((member) => ({
        employee_id: member.employee_id,
        role: member.role ?? '',
      })) ?? [],
  );
  const [employees, setEmployees] = useState<PayrollEmployee[]>([]);
  const [products, setProducts] = useState<MenuProduct[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .get('/payroll/employees')
      .then(({ data }) => setEmployees(data.employees ?? []))
      .catch(() => undefined);
    api
      .get('/products')
      .then(({ data }) =>
        setProducts(
          ((data.products ?? []) as MenuProduct[]).map(({ id, name, price }) => ({
            id,
            name,
            price: Number(price),
          })),
        ),
      )
      .catch(() => undefined);
  }, []);

  const productByName = useMemo(
    () => new Map(products.map((product) => [product.name.toLowerCase(), product])),
    [products],
  );
  const toMinor = (value: string) => Math.round(Number(value || 0) * factor);
  const lineTotalMinor = (line: DraftLine) =>
    eventLineTotal(Number(line.quantity || 0), toMinor(line.price));
  const subtotal = lines.reduce((sum, line) => sum + lineTotalMinor(line), 0);
  const total = Math.max(0, subtotal - toMinor(discount));

  const addLine = (kind: EventLineKind) =>
    setLines((current) => [
      ...current,
      {
        key: newKey(),
        kind,
        name: '',
        product_id: null,
        quantity: kind === 'package' ? guests || '1' : '1',
        unit: kind === 'package' ? t('perHead') : '',
        price: '',
      },
    ]);
  const updateLine = (key: string, patch: Partial<DraftLine>) =>
    setLines((current) =>
      current.map((line) => {
        if (line.key !== key) return line;
        const next = { ...line, ...patch };
        if (patch.name !== undefined && line.kind === 'item') {
          const product = productByName.get(patch.name.trim().toLowerCase());
          next.product_id = product?.id ?? null;
          if (product && !line.price) next.price = String(product.price);
        }
        return next;
      }),
    );

  const linesValid = lines.every(
    (line) => line.name.trim() && Number(line.quantity) > 0 && Number(line.price || 0) >= 0,
  );
  const valid = title.trim() && date && contactName.trim() && linesValid;

  const save = async () => {
    const body = {
      title: title.trim(),
      occasion: occasion.trim() || null,
      event_date: date,
      start_time: time || null,
      venue: venue.trim() || null,
      guest_count: Math.max(0, Math.round(Number(guests || 0))),
      contact_name: contactName.trim(),
      contact_phone: contactPhone.trim() || null,
      discount_minor: toMinor(discount),
      notes: notes.trim() || null,
      kitchen_notes: kitchenNotes.trim() || null,
      lines: lines.map((line) => ({
        kind: line.kind,
        name: line.name.trim(),
        product_id: line.product_id,
        quantity: Number(line.quantity),
        unit: line.unit.trim() || null,
        unit_price_minor: toMinor(line.price),
      })),
      staff: staff.filter((member) => member.employee_id),
    };
    setSaving(true);
    try {
      const { data } = event
        ? await api.patch(`/events/${event.id}`, body)
        : await api.post('/events', body);
      toast.success(t('saved'));
      onSaved(data.event as EventRecord);
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const input = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    props: React.InputHTMLAttributes<HTMLInputElement> & { wide?: boolean; testId?: string } = {},
  ) => {
    const { wide, testId, ...rest } = props;
    return (
      <label className={wide ? 'col-span-2' : undefined}>
        <span className="mb-1 block text-muted-foreground">{label}</span>
        <input
          className={FIELD}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          data-testid={testId}
          {...rest}
        />
      </label>
    );
  };
  const kindLabel = (kind: EventLineKind) =>
    kind === 'package' ? t('kindPackage') : kind === 'item' ? t('kindItem') : t('kindCharge');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="event-editor-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      data-testid="event-editor"
    >
      <div className="flex max-h-[94vh] w-full max-w-4xl flex-col rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-border p-5">
          <h2 id="event-editor-title" className="text-lg font-bold text-foreground">
            {event ? t('editEvent') : t('newEvent')}
          </h2>
          <button
            onClick={onClose}
            aria-label={tCommon('close')}
            className="touch-target rounded-full text-muted-foreground hover:text-foreground"
          >
            <X size={20} />
          </button>
        </div>
        <div className="flex-1 space-y-5 overflow-y-auto p-5 text-sm">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {input(t('eventTitle'), title, setTitle, {
              wide: true,
              maxLength: EVENT_FIELD_LIMITS.title,
              testId: 'event-title',
            })}
            {input(t('occasion'), occasion, setOccasion, {
              maxLength: EVENT_FIELD_LIMITS.occasion,
              placeholder: t('occasionHint'),
            })}
            {input(t('guests'), guests, setGuests, {
              type: 'number',
              min: 0,
              inputMode: 'numeric',
              testId: 'event-guests',
            })}
            {input(t('date'), date, setDate, { type: 'date', testId: 'event-date' })}
            {input(t('time'), time, setTime, { type: 'time' })}
            {input(t('venue'), venue, setVenue, {
              wide: true,
              maxLength: EVENT_FIELD_LIMITS.venue,
            })}
            {input(t('contactName'), contactName, setContactName, {
              wide: true,
              maxLength: EVENT_FIELD_LIMITS.contact_name,
              testId: 'event-contact-name',
            })}
            {input(t('contactPhone'), contactPhone, setContactPhone, {
              inputMode: 'tel',
              maxLength: EVENT_FIELD_LIMITS.contact_phone,
            })}
          </div>

          <section>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h3 className="me-auto font-semibold text-foreground">{t('menuAndCharges')}</h3>
              <Button
                size="sm"
                variant="outline"
                onClick={() => addLine('package')}
                data-testid="event-add-package"
              >
                <Plus size={14} className="me-1" /> {t('addPackage')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => addLine('item')}
                data-testid="event-add-item"
              >
                <Plus size={14} className="me-1" /> {t('addItem')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => addLine('charge')}
                data-testid="event-add-charge"
              >
                <Plus size={14} className="me-1" /> {t('addCharge')}
              </Button>
            </div>
            <datalist id="event-menu-items">
              {products.map((product) => (
                <option key={product.id} value={product.name} />
              ))}
            </datalist>
            {lines.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-4 text-center text-muted-foreground">
                {t('noLines')}
              </p>
            ) : (
              <div className="space-y-2">
                {lines.map((line) => (
                  <div
                    key={line.key}
                    className="grid grid-cols-12 items-end gap-2 rounded-lg border border-border p-2"
                    data-testid="event-line"
                  >
                    <span className="col-span-12 text-xs font-semibold text-brand md:col-span-1 md:pb-2.5">
                      {kindLabel(line.kind)}
                    </span>
                    <label className="col-span-12 md:col-span-4">
                      <span className="sr-only">{t('lineName')}</span>
                      <input
                        className={FIELD}
                        value={line.name}
                        placeholder={t('lineName')}
                        maxLength={EVENT_FIELD_LIMITS.line_name}
                        list={line.kind === 'item' ? 'event-menu-items' : undefined}
                        onChange={(e) => updateLine(line.key, { name: e.target.value })}
                        data-testid="event-line-name"
                      />
                    </label>
                    <label className="col-span-3 md:col-span-1">
                      <span className="mb-1 block text-xs text-muted-foreground">
                        {t('quantity')}
                      </span>
                      <input
                        className={FIELD}
                        type="number"
                        min="0"
                        step="any"
                        inputMode="decimal"
                        value={line.quantity}
                        onChange={(e) => updateLine(line.key, { quantity: e.target.value })}
                        data-testid="event-line-quantity"
                      />
                    </label>
                    <label className="col-span-3 md:col-span-2">
                      <span className="mb-1 block text-xs text-muted-foreground">{t('unit')}</span>
                      <input
                        className={FIELD}
                        value={line.unit}
                        maxLength={EVENT_FIELD_LIMITS.line_unit}
                        onChange={(e) => updateLine(line.key, { unit: e.target.value })}
                      />
                    </label>
                    <label className="col-span-3 md:col-span-2">
                      <span className="mb-1 block text-xs text-muted-foreground">
                        {t('unitPrice')} ({currencyCode})
                      </span>
                      <input
                        className={FIELD}
                        type="number"
                        min="0"
                        step="any"
                        inputMode="decimal"
                        value={line.price}
                        onChange={(e) => updateLine(line.key, { price: e.target.value })}
                        data-testid="event-line-price"
                      />
                    </label>
                    <span className="col-span-2 pb-2.5 text-end font-semibold tabular-nums md:col-span-1">
                      {fmt(lineTotalMinor(line) / factor)}
                    </span>
                    <button
                      type="button"
                      aria-label={t('removeLine')}
                      onClick={() =>
                        setLines((current) => current.filter((l) => l.key !== line.key))
                      }
                      className="col-span-1 justify-self-end pb-2.5 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-3 ms-auto grid max-w-xs grid-cols-2 gap-x-4 gap-y-1">
              <span className="text-muted-foreground">{t('subtotal')}</span>
              <span className="text-end tabular-nums">{fmt(subtotal / factor)}</span>
              <label className="self-center text-muted-foreground" htmlFor="event-discount">
                {t('discount')}
              </label>
              <input
                id="event-discount"
                className={`${FIELD} text-end`}
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                value={discount}
                onChange={(e) => setDiscount(e.target.value)}
              />
              <span className="font-semibold">{t('total')}</span>
              <span
                className="text-end font-semibold tabular-nums"
                data-testid="event-editor-total"
              >
                {fmt(total / factor)}
              </span>
            </div>
          </section>

          <section>
            <div className="mb-2 flex items-center gap-2">
              <h3 className="me-auto font-semibold text-foreground">{t('staff')}</h3>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setStaff((current) => [...current, { employee_id: '', role: '' }])}
                disabled={employees.length === 0}
              >
                <Plus size={14} className="me-1" /> {t('addStaff')}
              </Button>
            </div>
            {staff.length === 0 ? (
              <p className="text-muted-foreground">{t('noStaff')}</p>
            ) : (
              <div className="space-y-2">
                {staff.map((member, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <select
                      className={`${FIELD} min-w-0 flex-1`}
                      value={member.employee_id}
                      aria-label={t('staff')}
                      onChange={(e) =>
                        setStaff((current) =>
                          current.map((m, i) =>
                            i === index ? { ...m, employee_id: e.target.value } : m,
                          ),
                        )
                      }
                    >
                      <option value="">{t('chooseEmployee')}</option>
                      {employees
                        .filter(
                          (employee) =>
                            employee.id === member.employee_id ||
                            !staff.some((m) => m.employee_id === employee.id),
                        )
                        .map((employee) => (
                          <option key={employee.id} value={employee.id}>
                            {employee.name}
                            {employee.job_title ? ` · ${employee.job_title}` : ''}
                          </option>
                        ))}
                    </select>
                    <input
                      className={`${FIELD} w-48 shrink-0`}
                      value={member.role}
                      placeholder={t('staffRole')}
                      maxLength={EVENT_FIELD_LIMITS.staff_role}
                      onChange={(e) =>
                        setStaff((current) =>
                          current.map((m, i) => (i === index ? { ...m, role: e.target.value } : m)),
                        )
                      }
                    />
                    <button
                      type="button"
                      aria-label={t('removeLine')}
                      onClick={() => setStaff((current) => current.filter((_, i) => i !== index))}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label>
              <span className="mb-1 block text-muted-foreground">{t('notes')}</span>
              <textarea
                className={FIELD}
                rows={3}
                maxLength={EVENT_FIELD_LIMITS.notes}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>
            <label>
              <span className="mb-1 block text-muted-foreground">{t('kitchenNotes')}</span>
              <textarea
                className={FIELD}
                rows={3}
                maxLength={EVENT_FIELD_LIMITS.kitchen_notes}
                value={kitchenNotes}
                onChange={(e) => setKitchenNotes(e.target.value)}
              />
            </label>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-border p-5">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={!valid || saving} data-testid="event-save">
            {saving && <Loader2 size={16} className="animate-spin" />}
            {tCommon('save')}
          </Button>
        </div>
      </div>
    </div>
  );
}
