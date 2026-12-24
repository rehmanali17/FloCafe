'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { AlertTriangle, Paperclip } from 'lucide-react';
import api from '@/lib/api';
import { Ltr } from '@/components/layout/Ltr';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ExpenseBillsPanel } from '@/components/expenses/ExpenseBillsPanel';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import type { ShiftExpenseBillRow } from '@shared/expense-bills';

/** Cash expenses paid from one shift's drawer, with their bills, for the shift-close count. */
export function ShiftExpenseBills({ sessionId }: { sessionId: number }) {
  const t = useTranslations('expenses');
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const fmt = useFormatCurrency();
  const canView = tenantCan(currentTenant, 'expenses.view');
  const canManage = tenantCan(currentTenant, 'expenses.manage');
  const [rows, setRows] = useState<ShiftExpenseBillRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<ShiftExpenseBillRow | null>(null);

  const load = useCallback(async () => {
    try {
      const { data } = await api.get(`/expenses/shift-sessions/${sessionId}/bills`);
      setRows((data.payments ?? []) as ShiftExpenseBillRow[]);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!canView) return;
    let active = true;
    api
      .get(`/expenses/shift-sessions/${sessionId}/bills`)
      .then(({ data }) => active && setRows((data.payments ?? []) as ShiftExpenseBillRow[]))
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [canView, sessionId]);

  if (!canView) return null;
  const missing = (rows ?? []).filter((row) => !row.is_reversal && row.bill_count === 0).length;

  return (
    <div
      className="space-y-2 rounded-lg border border-border p-3"
      data-testid="shift-expense-bills"
    >
      <p className="text-sm font-medium text-foreground">{t('shiftBillsTitle')}</p>
      {failed && <p className="text-xs text-red-600">{t('billsLoadFailed')}</p>}
      {rows !== null && rows.length === 0 && (
        <p className="text-xs text-muted-foreground">{t('shiftBillsEmpty')}</p>
      )}
      {missing > 0 && (
        <p
          className="flex items-center gap-1.5 text-xs text-amber-800 dark:text-amber-300"
          data-testid="shift-expense-bills-missing"
        >
          <AlertTriangle size={14} className="shrink-0" />
          {t('shiftBillsMissing', { count: missing })}
        </p>
      )}
      {(rows ?? []).length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {(rows ?? []).map((row) => (
            <li key={row.payment_id}>
              <button
                type="button"
                onClick={() => setOpen(row)}
                className="flex w-full items-center justify-between gap-2 py-1.5 text-start hover:bg-muted"
                data-testid="shift-expense-bill-row"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-foreground">{row.description}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {row.payee ? `${row.payee} · ` : ''}
                    {row.category_name}
                    {row.is_reversal ? ` · ${t('shiftBillReversal')}` : ''}
                  </span>
                </span>
                {row.bill_count > 0 ? (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <Paperclip size={12} /> {row.bill_count}
                  </span>
                ) : (
                  <span className="text-xs text-amber-700 dark:text-amber-400">
                    {t('billMissing')}
                  </span>
                )}
                <span className="font-medium tabular-nums text-foreground">
                  <Ltr>
                    {row.is_reversal ? '−' : ''}
                    {fmt(row.amount_minor / getCurrencyMinorUnitFactor(row.currency_code))}
                  </Ltr>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={Boolean(open)} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="truncate pe-8">{open?.description}</DialogTitle>
            <DialogDescription>{open?.category_name}</DialogDescription>
          </DialogHeader>
          {open && (
            <ExpenseBillsPanel
              expenseId={open.expense_id}
              canEdit={canManage}
              onChanged={() => void load()}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
