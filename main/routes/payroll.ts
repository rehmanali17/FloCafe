/**
 * Payroll API. Payroll is part of the expense area, so it uses the expense permissions: reading
 * needs `expenses.view`; changes need `expenses.manage`; paying out also needs `expenses.pay` (and
 * drawer authority for cash), and voiding a payout needs `expenses.reverse`.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { getDatabase, getSettingValue, withTxn } from '../db';
import { hasPermission, requirePermission } from '../services/authorization';
import { recordAudit } from '../services/audit-log';
import {
  PayrollError,
  addEntry,
  createEmployee,
  currentPeriod,
  employeeTotals,
  entryForEmployee,
  getEmployee,
  listEmployees,
  listEntries,
  payrollSummary,
  requirePeriod,
  runMonthlySalaries,
  updateEmployee,
  voidEntry,
} from '../services/payroll';
import { isPayrollPayout, type PayrollEntryKind } from '../../shared/payroll';

const router = Router();

interface AuthedRequest extends Request {
  user?: { userId?: string };
}

const actor = (req: Request) => String((req as AuthedRequest).user?.userId || '');

function sendError(res: Response, error: unknown): void {
  const details = error as { statusCode?: unknown; message?: unknown; code?: unknown };
  const status = Number.isInteger(details.statusCode) ? (details.statusCode as number) : 500;
  if (status >= 500) console.error('[API] Internal error:', error);
  res.status(status).json({
    error: status >= 500 ? 'Internal server error' : details.message,
    ...(typeof details.code === 'string' && details.code ? { code: details.code } : {}),
  });
}

function need(userId: string, ...permissions: Parameters<typeof hasPermission>[1][]): void {
  if (!userId) throw new PayrollError('Authentication required', 401, 'authentication_required');
  if (!permissions.every((permission) => hasPermission(userId, permission))) {
    throw new PayrollError('Insufficient permissions', 403, 'permission_denied');
  }
}

function requireManage(req: Request, res: Response, next: NextFunction): void {
  try {
    need(actor(req), 'expenses.view', 'expenses.manage');
    next();
  } catch (error) {
    sendError(res, error);
  }
}

router.get('/summary', requirePermission('expenses.view'), (req: Request, res: Response) => {
  try {
    const period =
      req.query.period === undefined ? currentPeriod() : requirePeriod(req.query.period);
    res.json({
      period,
      current_period: currentPeriod(),
      rows: payrollSummary(getDatabase(), period, req.query.include_inactive === 'true'),
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/employees', requirePermission('expenses.view'), (req: Request, res: Response) => {
  try {
    res.json({ employees: listEmployees(getDatabase(), req.query.include_inactive === 'true') });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/employees', requireManage, (req: Request, res: Response) => {
  try {
    const employee = withTxn(() => {
      const created = createEmployee(getDatabase(), req.body || {}, actor(req));
      recordAudit({
        action: 'payroll_employee.created',
        entityId: created.id,
        details: { pay_type: created.pay_type },
      });
      return created;
    });
    res.status(201).json({ employee });
  } catch (error) {
    sendError(res, error);
  }
});

router.patch('/employees/:id', requireManage, (req: Request, res: Response) => {
  try {
    const employee = withTxn(() => {
      const updated = updateEmployee(getDatabase(), String(req.params.id), req.body || {});
      recordAudit({
        action: 'payroll_employee.updated',
        entityId: updated.id,
        details: { fields: Object.keys(req.body || {}) },
      });
      return updated;
    });
    res.json({ employee });
  } catch (error) {
    sendError(res, error);
  }
});

router.get(
  '/employees/:id/entries',
  requirePermission('expenses.view'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const id = String(req.params.id);
      const period = req.query.period === undefined ? undefined : requirePeriod(req.query.period);
      res.json({
        employee: getEmployee(db, id),
        entries: listEntries(db, id, period),
        ...(period ? employeeTotals(db, id, period) : {}),
      });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post('/employees/:id/entries', requireManage, (req: Request, res: Response) => {
  try {
    const userId = actor(req);
    const body = req.body || {};
    const kind = body.kind as PayrollEntryKind;
    if (isPayrollPayout(kind)) {
      need(userId, 'expenses.pay');
      if (body.method === 'cash') need(userId, 'cash.movements.manage');
    }
    const outcome = withTxn(() => {
      const result = addEntry(getDatabase(), String(req.params.id), body, userId);
      recordAudit({
        action: 'payroll_entry.created',
        entityId: result.entry.id,
        details: {
          employee_id: result.entry.employee_id,
          kind: result.entry.kind,
          period: result.entry.period,
          amount_minor: result.entry.amount_minor,
          ...(result.expense_id
            ? { expense_id: result.expense_id, method: result.entry.method }
            : {}),
        },
      });
      return result;
    });
    res.status(201).json(outcome);
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  '/employees/:id/entries/:entryId/void',
  requireManage,
  (req: Request, res: Response) => {
    try {
      const userId = actor(req);
      const db = getDatabase();
      const existing = entryForEmployee(db, String(req.params.id), String(req.params.entryId));
      if (existing.expense_id) {
        need(userId, 'expenses.reverse');
        if (existing.method === 'cash') need(userId, 'cash.movements.manage');
      }
      const entry = withTxn(() => {
        const voided = voidEntry(db, existing.id, (req.body || {}).reason, userId);
        recordAudit({
          action: 'payroll_entry.voided',
          entityId: voided.id,
          details: {
            employee_id: voided.employee_id,
            kind: voided.kind,
            reason: voided.void_reason,
          },
        });
        return voided;
      });
      res.json({ entry });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post('/run', requireManage, (req: Request, res: Response) => {
  try {
    const entries = withTxn(() => {
      const created = runMonthlySalaries(getDatabase(), (req.body || {}).period, actor(req));
      for (const entry of created) {
        recordAudit({
          action: 'payroll_entry.created',
          entityId: entry.id,
          details: {
            employee_id: entry.employee_id,
            kind: entry.kind,
            period: entry.period,
            amount_minor: entry.amount_minor,
          },
        });
      }
      return created;
    });
    res.status(201).json({ entries });
  } catch (error) {
    sendError(res, error);
  }
});

router.get(
  '/employees/:id/payslip',
  requirePermission('expenses.view'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const id = String(req.params.id);
      const period = requirePeriod(req.query.period);
      res.json({
        business_name: getSettingValue('business_name') ?? '',
        employee: getEmployee(db, id),
        month: period,
        entries: listEntries(db, id, period).filter((entry) => !entry.voided_at),
        totals: employeeTotals(db, id, period),
      });
    } catch (error) {
      sendError(res, error);
    }
  },
);

export const payrollRoutes = router;
