/**
 * Pay later API. Reading balances needs `customers.view`; recording a repayment also needs
 * `payments.take`, and voiding one needs `refunds.initiate`. Cash follows the POS shift rules.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { getDatabase, withTxn } from '../db';
import { hasPermission } from '../services/authorization';
import { recordAudit } from '../services/audit-log';
import { fromMinorUnits } from '../services/audit-amount';
import {
  PayLaterError,
  getPayLaterAccount,
  listPayLaterBalances,
  recordRepayment,
  voidRepayment,
} from '../services/pay-later';

const router = Router();

const actor = (req: Request) =>
  String((req as Request & { user?: { userId?: string } }).user?.userId || '');

function sendError(res: Response, error: unknown): void {
  const details = error as { statusCode?: unknown; message?: unknown; code?: unknown };
  const status = Number.isInteger(details.statusCode) ? (details.statusCode as number) : 500;
  if (status >= 500) console.error('[API] Internal error:', error);
  res.status(status).json({
    error: status >= 500 ? 'Internal server error' : details.message,
    ...(typeof details.code === 'string' && details.code ? { code: details.code } : {}),
  });
}

function requireAll(...permissions: Parameters<typeof hasPermission>[1][]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const userId = actor(req);
    if (!userId) {
      sendError(res, new PayLaterError('Authentication required', 401, 'authentication_required'));
      return;
    }
    if (!permissions.every((permission) => hasPermission(userId, permission))) {
      sendError(res, new PayLaterError('Insufficient permissions', 403, 'permission_denied'));
      return;
    }
    next();
  };
}

router.get('/balances', requireAll('customers.view'), (_req: Request, res: Response) => {
  try {
    res.json({ balances: listPayLaterBalances(getDatabase()) });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/customers/:id', requireAll('customers.view'), (req: Request, res: Response) => {
  try {
    res.json({ account: getPayLaterAccount(getDatabase(), String(req.params.id)) });
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  '/customers/:id/repayments',
  requireAll('customers.view', 'payments.take'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const customerId = String(req.params.id);
      const repayment = withTxn(() => {
        const created = recordRepayment(db, customerId, req.body || {}, actor(req));
        if (created.replayed) return created;
        recordAudit({
          action: 'pay_later_repayment.created',
          entityId: created.id,
          amount: fromMinorUnits(created.amount_minor),
          details: { customer_id: customerId, method: created.method_name },
        });
        return created;
      });
      res.status(201).json({ repayment, account: getPayLaterAccount(db, customerId) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

router.post(
  '/repayments/:id/void',
  requireAll('customers.view', 'refunds.initiate'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const repayment = withTxn(() => {
        const voided = voidRepayment(db, String(req.params.id), req.body?.reason, actor(req));
        recordAudit({
          action: 'pay_later_repayment.voided',
          entityId: voided.id,
          amount: fromMinorUnits(voided.amount_minor),
          details: { customer_id: voided.customer_id, reason: voided.void_reason },
        });
        return voided;
      });
      res.json({ repayment, account: getPayLaterAccount(db, repayment.customer_id) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

export { router as payLaterRoutes };
