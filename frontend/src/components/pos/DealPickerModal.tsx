'use client';

import { useEffect, useMemo, useState } from 'react';
import { Check, Loader2, Minus, Plus, X } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { formatCurrencyForTenant } from '@/lib/countries';
import { loadDeals } from '@/lib/deal-cart';
import { dealChoiceAddon, dealChoiceSlotId, isDealChoice, optionLabel } from '@/lib/deal-choices';
import type { Addon, Product, ProductVariant } from '@/lib/types';
import type { DealSlot } from '@shared/deals';

interface DealPickerProps {
  product: Product;
  currency: string;
  country?: string;
  onAdd: (
    product: Product,
    quantity: number,
    addons: Addon[],
    specialInstructions: string,
    variant: ProductVariant | null,
  ) => void;
  onClose: () => void;
  initialQuantity?: number;
  initialAddons?: Addon[];
  initialInstructions?: string;
  mode?: 'add' | 'edit';
}

/** Picks one item per deal slot; fixed slots are shown as included. */
export default function DealPickerModal({
  product,
  currency,
  country,
  onAdd,
  onClose,
  initialQuantity = 1,
  initialAddons = [],
  initialInstructions = '',
  mode = 'add',
}: DealPickerProps) {
  const t = useTranslations('pos');
  const tDeals = useTranslations('deals');
  const tenantFmt = useFormatCurrency();
  const fmt = country ? (n: number) => formatCurrencyForTenant(n, country, currency) : tenantFmt;
  const [slots, setSlots] = useState<DealSlot[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [quantity, setQuantity] = useState(Math.max(1, Math.round(initialQuantity)));
  const [instructions, setInstructions] = useState(initialInstructions);
  const [chosen, setChosen] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      initialAddons.filter(isDealChoice).map((addon) => [dealChoiceSlotId(addon), addon.id]),
    ),
  );

  useEffect(() => {
    let active = true;
    loadDeals()
      .then((deals) => {
        if (active) setSlots(deals.find((deal) => deal.product_id === product.id)?.slots ?? []);
      })
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [product.id]);

  const selection = useMemo(() => {
    if (!slots) return null;
    return slots.map((slot) => {
      const available = slot.options.filter((option) => option.is_available);
      const fixed = slot.options.length === 1 ? slot.options[0] : null;
      const option =
        fixed ?? available.find((candidate) => candidate.id === chosen[slot.id]) ?? null;
      return { slot, option };
    });
  }, [slots, chosen]);

  const complete =
    selection !== null &&
    selection.length > 0 &&
    selection.every(({ option }) => option !== null && option.is_available);
  const upgrades = (selection ?? []).reduce(
    (sum, { option }) => sum + (option?.price_delta ?? 0),
    0,
  );
  const unitPrice = Number(product.price) + upgrades;

  const handleAdd = () => {
    if (!complete || !selection) return;
    const addons = selection.map(({ slot, option }, index) =>
      dealChoiceAddon(slot, option!, index),
    );
    onAdd(product, quantity, addons, instructions.trim(), null);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="deal-picker-title"
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
      data-testid="deal-picker"
    >
      <div className="bg-card dark:bg-popover border border-border rounded-2xl w-full max-w-lg max-h-[92vh] flex flex-col shadow-2xl">
        <div className="flex justify-between items-center p-5 border-b border-border">
          <div>
            <h2 id="deal-picker-title" className="text-lg font-bold text-foreground">
              {product.name}
            </h2>
            <p className="text-brand font-semibold tabular-nums">{fmt(Number(product.price))}</p>
          </div>
          <button
            onClick={onClose}
            className="touch-target rounded-full text-muted-foreground hover:text-foreground active:bg-muted"
            aria-label={t('close')}
          >
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {failed && <p className="text-sm text-red-600">{tDeals('loadFailed')}</p>}
          {!failed && slots === null && (
            <div className="flex justify-center py-6">
              <Loader2 size={22} className="animate-spin text-muted-foreground" />
            </div>
          )}
          {slots !== null && slots.length === 0 && (
            <p className="text-sm text-muted-foreground">{tDeals('notSetUp')}</p>
          )}
          {(selection ?? []).map(({ slot, option: picked }) => (
            <div key={slot.id} data-testid="deal-picker-slot">
              <p className="mb-2 text-sm font-semibold text-foreground">
                {slot.quantity > 1 ? `${slot.quantity}× ${slot.name}` : slot.name}
                <span className="ms-2 text-xs font-normal text-muted-foreground">
                  {slot.options.length === 1 ? tDeals('included') : tDeals('chooseOne')}
                </span>
              </p>
              <div className="space-y-1.5" role="radiogroup" aria-label={slot.name}>
                {slot.options.map((option) => {
                  const isSel = picked?.id === option.id;
                  const fixed = slot.options.length === 1;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={isSel}
                      disabled={fixed || !option.is_available}
                      onClick={() => setChosen((current) => ({ ...current, [slot.id]: option.id }))}
                      className={`w-full min-h-12 flex items-center justify-between gap-3 px-3 py-2 rounded-xl border text-sm text-start transition-colors disabled:cursor-default ${
                        isSel
                          ? 'border-brand bg-brand-light dark:bg-[var(--color-brand-light)]'
                          : 'border-border bg-card'
                      } ${option.is_available ? '' : 'opacity-50'}`}
                      data-testid="deal-picker-option"
                    >
                      <span className="flex items-center gap-2 font-medium text-foreground">
                        {isSel && <Check size={16} className="text-brand" />}
                        {optionLabel(option)}
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {!option.is_available
                          ? tDeals('unavailable')
                          : option.price_delta > 0
                            ? `+${fmt(option.price_delta)}`
                            : fixed
                              ? null
                              : t('freeAddon')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          {slots !== null && slots.length > 0 && (
            <div>
              <label
                htmlFor="deal-note"
                className="mb-1 block text-sm font-semibold text-foreground"
              >
                {t('specialInstructions')}
              </label>
              <textarea
                id="deal-note"
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
                placeholder={t('specialInstructionsPlaceholder')}
                rows={2}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand/30"
              />
            </div>
          )}
        </div>

        <div className="p-5 border-t border-border space-y-3">
          <div className="flex items-center justify-center gap-4">
            <button
              onClick={() => setQuantity((current) => Math.max(1, current - 1))}
              disabled={quantity <= 1}
              className="touch-target rounded-full bg-muted flex items-center justify-center disabled:opacity-50"
              aria-label={t('quantity')}
            >
              <Minus size={18} />
            </button>
            <span className="text-lg font-bold w-10 text-center tabular-nums">{quantity}</span>
            <button
              onClick={() => setQuantity((current) => current + 1)}
              className="touch-target rounded-full bg-muted flex items-center justify-center"
              aria-label={t('addItems')}
            >
              <Plus size={18} />
            </button>
          </div>
          <Button
            onClick={handleAdd}
            disabled={!complete}
            className="w-full"
            size="lg"
            data-testid="deal-picker-add"
          >
            {mode === 'edit'
              ? t('saveItemChanges', { total: fmt(unitPrice * quantity) })
              : t('addToCart', { total: fmt(unitPrice * quantity) })}
          </Button>
        </div>
      </div>
    </div>
  );
}
