'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { CalendarPlus, Pencil, Plus } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { getCurrencyMinorUnitFactor } from '@/lib/countries';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { extractApiErrorMessage } from '@/lib/api-error';
import EmployeeFormModal from '@/components/payroll/EmployeeFormModal';
import EmployeeLedger from '@/components/payroll/EmployeeLedger';
import type { PayrollEmployee, PayrollSummaryRow } from '@shared/payroll';

export default function PayrollPage() {
  const t = useTranslations('payroll');
  const tNav = useTranslations('nav');
  const tCommon = useTranslations('common');
  const currentTenant = useAuthStore((state) => state.currentTenant);
  const fmt = useFormatCurrency();
  const canManage = tenantCan(currentTenant, 'expenses.manage');
  const [period, setPeriod] = useState('');
  const [rows, setRows] = useState<PayrollSummaryRow[] | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [denied, setDenied] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [editing, setEditing] = useState<PayrollEmployee | 'new' | null>(null);
  const [ledger, setLedger] = useState<PayrollEmployee | null>(null);
  const [running, setRunning] = useState(false);
  const refresh = useCallback(() => setRefreshKey((key) => key + 1), []);
  const currency = currentTenant?.currency ?? '';

  useEffect(() => {
    let active = true;
    api
      .get('/payroll/summary', {
        params: { ...(period ? { period } : {}), include_inactive: showInactive },
      })
      .then(({ data }) => {
        if (!active) return;
        setRows(data.rows ?? []);
        if (!period) setPeriod(data.period);
      })
      .catch((error) => {
        if (!active) return;
        if (error?.response?.status === 403) setDenied(true);
        else toast.error(t('loadFailed'));
      });
    return () => {
      active = false;
    };
  }, [period, showInactive, refreshKey, t]);

  const money = (minor: number, code: string) => fmt(minor / getCurrencyMinorUnitFactor(code));

  const runSalaries = async () => {
    setRunning(true);
    try {
      const { data } = await api.post('/payroll/run', { period });
      toast.success(t('runDone', { count: (data.entries ?? []).length }));
      refresh();
    } catch (error) {
      toast.error(extractApiErrorMessage(error, t('saveFailed')));
    } finally {
      setRunning(false);
    }
  };

  if (denied) {
    return (
      <div className="flex h-full items-center justify-center" data-testid="payroll-page">
        <p className="text-lg font-semibold">{t('permissionDenied')}</p>
      </div>
    );
  }

  return (
    <div className="dashboard-scroll-shell flex h-full min-h-0 flex-col" data-testid="payroll-page">
      <div className="mb-4 flex shrink-0 flex-wrap items-center gap-3">
        <h1 className="me-auto text-2xl font-bold text-foreground">{tNav('payroll')}</h1>
        <label className="text-sm">
          <span className="me-2 text-muted-foreground">{t('month')}</span>
          <input
            type="month"
            value={period}
            onChange={(e) => e.target.value && setPeriod(e.target.value)}
            className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
            data-testid="payroll-period"
          />
        </label>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={showInactive}
            onChange={(e) => setShowInactive(e.target.checked)}
          />
          {t('showInactive')}
        </label>
        {canManage && (
          <>
            <Button
              variant="outline"
              onClick={() => void runSalaries()}
              disabled={running || !period}
              data-testid="payroll-run"
            >
              <CalendarPlus size={16} className="me-1" /> {t('runPayroll')}
            </Button>
            <Button onClick={() => setEditing('new')} data-testid="payroll-add-employee">
              <Plus size={16} className="me-1" /> {t('addEmployee')}
            </Button>
          </>
        )}
      </div>
      <p className="mb-3 text-xs text-muted-foreground">{t('pageHint')}</p>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-border bg-card">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-muted text-xs uppercase text-muted-foreground">
            <tr>
              <th className="p-3 text-start font-medium">{t('employee')}</th>
              <th className="p-3 text-start font-medium">{t('payType')}</th>
              <th className="p-3 text-end font-medium">{t('earned')}</th>
              <th className="p-3 text-end font-medium">{t('paid')}</th>
              <th className="p-3 text-end font-medium">{t('balance')}</th>
              <th className="p-3 text-end font-medium">{t('owedToDate')}</th>
              <th className="p-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {(rows ?? []).map((row) => (
              <tr
                key={row.employee.id}
                className="cursor-pointer hover:bg-muted"
                onClick={() => setLedger(row.employee)}
                data-testid="payroll-row"
              >
                <td className="p-3">
                  <p className="font-medium text-foreground">
                    {row.employee.name}
                    {!row.employee.is_active && (
                      <span className="ms-2 text-xs text-muted-foreground">
                        ({tCommon('inactive')})
                      </span>
                    )}
                  </p>
                  {row.employee.job_title && (
                    <p className="text-xs text-muted-foreground">{row.employee.job_title}</p>
                  )}
                </td>
                <td className="p-3 text-muted-foreground">
                  {row.employee.pay_type === 'monthly' ? t('payMonthly') : t('payDaily')} ·{' '}
                  {money(row.employee.rate_minor, row.employee.currency_code)}
                  {row.employee.pay_type === 'monthly' && !row.has_salary && (
                    <span className="ms-2 text-xs text-amber-700 dark:text-amber-400">
                      {t('salaryMissing')}
                    </span>
                  )}
                </td>
                <td className="p-3 text-end tabular-nums">
                  {money(row.period.earned_minor, row.employee.currency_code)}
                </td>
                <td className="p-3 text-end tabular-nums">
                  {money(row.period.paid_minor, row.employee.currency_code)}
                </td>
                <td className="p-3 text-end font-semibold tabular-nums">
                  {money(row.period.balance_minor, row.employee.currency_code)}
                </td>
                <td className="p-3 text-end tabular-nums">
                  {money(row.running.balance_minor, row.employee.currency_code)}
                </td>
                <td className="p-3 text-end">
                  {canManage && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={tCommon('edit')}
                      onClick={(event) => {
                        event.stopPropagation();
                        setEditing(row.employee);
                      }}
                    >
                      <Pencil size={14} />
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows === null && (
          <p className="py-10 text-center text-sm text-muted-foreground">{tCommon('loading')}</p>
        )}
        {rows?.length === 0 && (
          <p
            className="py-10 text-center text-sm text-muted-foreground"
            data-testid="payroll-empty"
          >
            {t('empty')}
          </p>
        )}
      </div>

      {editing && (
        <EmployeeFormModal
          employee={editing === 'new' ? null : editing}
          currencyCode={currency}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
      {ledger && period && (
        <EmployeeLedger
          employee={ledger}
          period={period}
          onClose={() => setLedger(null)}
          onChanged={refresh}
        />
      )}
    </div>
  );
}
