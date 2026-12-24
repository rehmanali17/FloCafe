'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2, X } from 'lucide-react';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { extractApiErrorMessage } from '@/lib/api-error';
import { clearDealCache } from '@/lib/deal-cart';
import type { Category, Product } from '@/lib/types';
import {
  DEAL_MAX_OPTIONS_PER_SLOT,
  DEAL_MAX_SLOT_QUANTITY,
  DEAL_MAX_SLOTS,
  type DealSlotInput,
} from '@shared/deals';

interface TaxCategoryOption {
  id: string;
  label: string;
  rate_percent?: number | null;
}

interface DraftOption {
  product_id: string;
  variant_id: string;
  price_delta: string;
}

interface DraftSlot {
  key: string;
  name: string;
  quantity: string;
  options: DraftOption[];
}

interface DealEditorModalProps {
  /** The deal being edited, or null for a new one. */
  deal: Product | null;
  products: Product[];
  categories: Category[];
  taxCategories: TaxCategoryOption[];
  defaultTaxCategoryId: string;
  currencySymbol: string;
  onClose: () => void;
  onSaved: () => void;
}

const FIELD =
  'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand';

let draftKey = 0;
const nextKey = () => `slot-${++draftKey}`;
const emptyOption = (): DraftOption => ({ product_id: '', variant_id: '', price_delta: '' });
const emptySlot = (): DraftSlot => ({
  key: nextKey(),
  name: '',
  quantity: '1',
  options: [emptyOption()],
});

/** Builds a deal: its own name, price and tax, and the slots of items it contains. */
export default function DealEditorModal({
  deal,
  products,
  categories,
  taxCategories,
  defaultTaxCategoryId,
  currencySymbol,
  onClose,
  onSaved,
}: DealEditorModalProps) {
  const t = useTranslations('deals');
  const tProducts = useTranslations('products');
  const tCommon = useTranslations('common');
  const [name, setName] = useState(deal?.name ?? '');
  const [price, setPrice] = useState(deal ? String(deal.price) : '');
  const [categoryId, setCategoryId] = useState(deal?.category_id ?? '');
  const [description, setDescription] = useState(deal?.description ?? '');
  const [taxCategoryId, setTaxCategoryId] = useState(
    deal ? (deal.tax_category_id ?? '') : defaultTaxCategoryId,
  );
  const [isActive, setIsActive] = useState(deal?.is_active ?? true);
  const [slots, setSlots] = useState<DraftSlot[] | null>(deal ? null : [emptySlot()]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!deal) return;
    let active = true;
    api
      .get(`/deals/${deal.id}`)
      .then(({ data }) => {
        if (!active) return;
        const loaded = (data.deal?.slots ?? []) as {
          name: string;
          quantity: number;
          options: { product_id: string; variant_id: string | null; price_delta: number }[];
        }[];
        setSlots(
          loaded.length
            ? loaded.map((slot) => ({
                key: nextKey(),
                name: slot.name,
                quantity: String(slot.quantity),
                options: slot.options.map((option) => ({
                  product_id: option.product_id,
                  variant_id: option.variant_id ?? '',
                  price_delta: option.price_delta ? String(option.price_delta) : '',
                })),
              }))
            : [emptySlot()],
        );
      })
      .catch(() => {
        if (!active) return;
        toast.error(t('loadFailed'));
        setSlots([emptySlot()]);
      });
    return () => {
      active = false;
    };
  }, [deal, t]);

  const sellable = products.filter(
    (product) => product.product_kind !== 'deal' && !product.allow_fractional_quantity,
  );
  const productById = new Map(products.map((product) => [product.id, product]));

  const updateSlot = (key: string, patch: Partial<DraftSlot>) =>
    setSlots((current) =>
      (current ?? []).map((slot) => (slot.key === key ? { ...slot, ...patch } : slot)),
    );
  const updateOption = (key: string, index: number, patch: Partial<DraftOption>) =>
    setSlots((current) =>
      (current ?? []).map((slot) =>
        slot.key === key
          ? {
              ...slot,
              options: slot.options.map((option, i) =>
                i === index ? { ...option, ...patch } : option,
              ),
            }
          : slot,
      ),
    );

  const save = async () => {
    if (!slots) return;
    const dealSlots: DealSlotInput[] = slots.map((slot) => ({
      name: slot.name.trim(),
      quantity: Number(slot.quantity) || 1,
      options: slot.options
        .filter((option) => option.product_id)
        .map((option) => ({
          product_id: option.product_id,
          variant_id: option.variant_id || null,
          price_delta: option.price_delta ? Number(option.price_delta) : 0,
        })),
    }));
    const body = {
      name: name.trim(),
      price: Number(price),
      category_id: categoryId || null,
      description: description.trim() || null,
      tax_category_id: taxCategoryId || null,
      is_active: isActive,
      requires_kitchen: false,
      deal_slots: dealSlots,
    };
    setSaving(true);
    try {
      if (deal) await api.put(`/products/${deal.id}`, body);
      else await api.post('/products', { ...body, product_kind: 'deal' });
      clearDealCache();
      toast.success(t('saved'));
      onSaved();
    } catch (error) {
      toast.error(extractApiErrorMessage(error, tProducts('failedToSave')));
    } finally {
      setSaving(false);
    }
  };

  const canSave =
    !saving &&
    slots !== null &&
    name.trim().length > 0 &&
    price !== '' &&
    Number(price) >= 0 &&
    slots.every((slot) => slot.name.trim() && slot.options.some((option) => option.product_id));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="deal-editor-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      data-testid="deal-editor"
    >
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-border p-5">
          <h2 id="deal-editor-title" className="text-lg font-bold text-foreground">
            {deal ? t('editDeal') : t('newDeal')}
          </h2>
          <button
            onClick={onClose}
            aria-label={tCommon('close')}
            className="touch-target rounded-full text-muted-foreground hover:text-foreground"
          >
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div className="grid grid-cols-2 gap-3">
            <label className="col-span-2 text-sm">
              <span className="mb-1 block text-muted-foreground">{tProducts('fieldName')}</span>
              <input
                className={FIELD}
                value={name}
                onChange={(e) => setName(e.target.value)}
                data-testid="deal-editor-name"
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">
                {tProducts('priceLabel', { currency: currencySymbol })}
              </span>
              <input
                className={FIELD}
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                data-testid="deal-editor-price"
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">{tProducts('fieldCategory')}</span>
              <select
                className={FIELD}
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
              >
                <option value="">{tProducts('selectPlaceholder')}</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted-foreground">
                {tProducts('taxRateGroupLabel')}
              </span>
              <select
                className={FIELD}
                value={taxCategoryId}
                onChange={(e) => setTaxCategoryId(e.target.value)}
              >
                <option value="">{tProducts('taxNoTax')}</option>
                {taxCategories.map((tc) => (
                  <option key={tc.id} value={tc.id}>
                    {tc.rate_percent != null ? `${tc.label} (${tc.rate_percent}%)` : tc.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <input
                type="checkbox"
                checked={isActive}
                onChange={(e) => setIsActive(e.target.checked)}
              />
              {tProducts('fieldActive')}
            </label>
            <label className="col-span-2 text-sm">
              <span className="mb-1 block text-muted-foreground">
                {tProducts('categoryDescription')}
              </span>
              <textarea
                className={FIELD}
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          <div>
            <h3 className="text-sm font-semibold text-foreground">{t('contents')}</h3>
            <p className="mb-3 text-xs text-muted-foreground">{t('contentsHint')}</p>
            {slots === null && <Loader2 size={20} className="animate-spin text-muted-foreground" />}
            <div className="space-y-3">
              {(slots ?? []).map((slot, slotIndex) => (
                <div
                  key={slot.key}
                  className="rounded-xl border border-border p-3"
                  data-testid="deal-editor-slot"
                >
                  <div className="mb-2 flex items-end gap-2">
                    <label className="flex-1 text-xs">
                      <span className="mb-1 block text-muted-foreground">
                        {t('slotLabel', { number: slotIndex + 1 })}
                      </span>
                      <input
                        className={FIELD}
                        value={slot.name}
                        placeholder={t('slotNamePlaceholder')}
                        onChange={(e) => updateSlot(slot.key, { name: e.target.value })}
                        data-testid="deal-editor-slot-name"
                      />
                    </label>
                    <label className="w-24 text-xs">
                      <span className="mb-1 block text-muted-foreground">{t('slotQuantity')}</span>
                      <input
                        className={FIELD}
                        type="number"
                        min="1"
                        max={DEAL_MAX_SLOT_QUANTITY}
                        value={slot.quantity}
                        onChange={(e) => updateSlot(slot.key, { quantity: e.target.value })}
                      />
                    </label>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={tCommon('remove')}
                      disabled={(slots ?? []).length === 1}
                      onClick={() =>
                        setSlots((current) => (current ?? []).filter((s) => s.key !== slot.key))
                      }
                    >
                      <Trash2 size={16} className="text-red-600" />
                    </Button>
                  </div>
                  <div className="space-y-2">
                    {slot.options.map((option, optionIndex) => {
                      const chosen = productById.get(option.product_id);
                      const variants = (chosen?.variants ?? []).filter(
                        (variant) => variant.is_active,
                      );
                      return (
                        <div key={optionIndex} className="flex items-center gap-2">
                          <select
                            className={cn(FIELD, 'min-w-0 flex-1')}
                            value={option.product_id}
                            onChange={(e) =>
                              updateOption(slot.key, optionIndex, {
                                product_id: e.target.value,
                                variant_id: '',
                              })
                            }
                            data-testid="deal-editor-option-product"
                          >
                            <option value="">{t('chooseItem')}</option>
                            {sellable.map((product) => (
                              <option key={product.id} value={product.id}>
                                {product.name}
                              </option>
                            ))}
                          </select>
                          {variants.length > 0 && (
                            <select
                              className={cn(FIELD, 'w-32 shrink-0')}
                              value={option.variant_id}
                              aria-label={t('size')}
                              onChange={(e) =>
                                updateOption(slot.key, optionIndex, { variant_id: e.target.value })
                              }
                            >
                              <option value="">{t('size')}</option>
                              {variants.map((variant) => (
                                <option key={variant.id} value={variant.id}>
                                  {variant.name}
                                </option>
                              ))}
                            </select>
                          )}
                          <input
                            className={cn(FIELD, 'w-28 shrink-0')}
                            type="number"
                            min="0"
                            step="any"
                            inputMode="decimal"
                            placeholder={t('extraCharge')}
                            aria-label={t('extraCharge')}
                            value={option.price_delta}
                            onChange={(e) =>
                              updateOption(slot.key, optionIndex, { price_delta: e.target.value })
                            }
                          />
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={tCommon('remove')}
                            disabled={slot.options.length === 1}
                            onClick={() =>
                              updateSlot(slot.key, {
                                options: slot.options.filter((_, i) => i !== optionIndex),
                              })
                            }
                          >
                            <X size={16} />
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-2"
                    disabled={slot.options.length >= DEAL_MAX_OPTIONS_PER_SLOT}
                    onClick={() =>
                      updateSlot(slot.key, { options: [...slot.options, emptyOption()] })
                    }
                    data-testid="deal-editor-add-option"
                  >
                    <Plus size={14} /> {t('addChoice')}
                  </Button>
                </div>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="mt-3"
              disabled={slots === null || slots.length >= DEAL_MAX_SLOTS}
              onClick={() => setSlots((current) => [...(current ?? []), emptySlot()])}
              data-testid="deal-editor-add-slot"
            >
              <Plus size={14} /> {t('addSlot')}
            </Button>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-border p-5">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={!canSave} data-testid="deal-editor-save">
            {saving && <Loader2 size={16} className="animate-spin" />}
            {saving ? tCommon('saving') : tCommon('save')}
          </Button>
        </div>
      </div>
    </div>
  );
}
