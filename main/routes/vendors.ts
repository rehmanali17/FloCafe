/**
 * Vendors API. Vendors belong to the expense area, so they use the expense permissions: reading
 * needs `expenses.view`; adding or changing a vendor also needs `expenses.manage`.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { getDatabase, withTxn } from '../db';
import { hasPermission, requirePermission } from '../services/authorization';
import { recordAudit } from '../services/audit-log';
import { getExpenseContext } from '../services/expenses';
import { VendorError, createVendor, listVendors, updateVendor } from '../services/vendors';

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

function requireManage(req: Request, res: Response, next: NextFunction): void {
  const userId = actor(req);
  if (!userId) {
    sendError(res, new VendorError('Authentication required', 401, 'authentication_required'));
    return;
  }
  if (!hasPermission(userId, 'expenses.view') || !hasPermission(userId, 'expenses.manage')) {
    sendError(res, new VendorError('Insufficient permissions', 403, 'permission_denied'));
    return;
  }
  next();
}

router.get('/', requirePermission('expenses.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const currency = getExpenseContext(db).currency_code;
    res.json({
      currency_code: currency,
      vendors: listVendors(db, currency, req.query.include_inactive === 'true'),
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/', requireManage, (req: Request, res: Response) => {
  try {
    const vendor = withTxn(() => {
      const created = createVendor(getDatabase(), req.body || {}, actor(req));
      recordAudit({ action: 'vendor.created', entityId: created.id, entityName: created.name });
      return created;
    });
    res.status(201).json({ vendor });
  } catch (error) {
    sendError(res, error);
  }
});

router.patch('/:id', requireManage, (req: Request, res: Response) => {
  try {
    const vendor = withTxn(() => {
      const updated = updateVendor(getDatabase(), String(req.params.id), req.body || {});
      recordAudit({
        action: 'vendor.updated',
        entityId: updated.id,
        entityName: updated.name,
        details: { fields: Object.keys(req.body || {}) },
      });
      return updated;
    });
    res.json({ vendor });
  } catch (error) {
    sendError(res, error);
  }
});

export const vendorRoutes = router;
