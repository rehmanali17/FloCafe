/**
 * Bills attached to expenses. Viewing needs `expenses.view`; attaching and removing need the
 * same view + manage pair as other expense writes. Uploads are JSON with base64 file data.
 */
import { Router, Request, Response } from 'express';
import { getDatabase, withTxn } from '../db';
import { requirePermission } from '../services/authorization';
import { recordAudit } from '../services/audit-log';
import { ExpenseServiceError } from '../services/expenses';
import {
  addExpenseBill,
  getExpenseBillContent,
  listExpenseBills,
  listShiftExpenseBills,
  removeExpenseBill,
} from '../services/expense-attachments';
import { actorId, requireExpenseWrite, sendError, type AuthedRequest } from './expenses';

const router = Router();

function billAuditDetails(bill: { mime_type: string; size_bytes: number }) {
  return { mime_type: bill.mime_type, size_bytes: bill.size_bytes };
}

/** RFC 6266 filename with an ASCII fallback, so any bill name survives the header. */
function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

router.get(
  '/shift-sessions/:sessionId/bills',
  requirePermission('expenses.view'),
  (req: Request, res: Response) => {
    try {
      const sessionId = Number(req.params.sessionId);
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new ExpenseServiceError(400, 'sessionId must be a positive integer');
      }
      res.json({ payments: listShiftExpenseBills(getDatabase(), sessionId) });
    } catch (error: unknown) {
      sendError(res, error);
    }
  },
);

router.get('/:id/bills', requirePermission('expenses.view'), (req: Request, res: Response) => {
  try {
    res.json({ bills: listExpenseBills(getDatabase(), String(req.params.id)) });
  } catch (error: unknown) {
    sendError(res, error);
  }
});

router.get(
  '/:id/bills/:billId/content',
  requirePermission('expenses.view'),
  (req: Request, res: Response) => {
    try {
      const { bill, data } = getExpenseBillContent(
        getDatabase(),
        String(req.params.id),
        String(req.params.billId),
      );
      res.set({
        'Content-Type': bill.mime_type,
        'Content-Length': String(data.length),
        'Content-Disposition': contentDisposition(bill.file_name),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      res.end(data);
    } catch (error: unknown) {
      sendError(res, error);
    }
  },
);

router.post('/:id/bills', requireExpenseWrite, (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const expenseId = String(req.params.id);
    const outcome = withTxn(() => {
      const result = addExpenseBill(db, expenseId, req.body || {}, actorId(req as AuthedRequest));
      if (result.created) {
        recordAudit({
          action: 'expense_bill.created',
          entityId: result.bill.id,
          details: { expense_id: expenseId, ...billAuditDetails(result.bill) },
        });
      }
      return result;
    });
    res.status(outcome.created ? 201 : 200).json({ bill: outcome.bill, created: outcome.created });
  } catch (error: unknown) {
    sendError(res, error);
  }
});

router.delete('/:id/bills/:billId', requireExpenseWrite, (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const expenseId = String(req.params.id);
    const bill = withTxn(() => {
      const removed = removeExpenseBill(
        db,
        expenseId,
        String(req.params.billId),
        actorId(req as AuthedRequest),
      );
      recordAudit({
        action: 'expense_bill.deleted',
        entityId: removed.id,
        details: { expense_id: expenseId, ...billAuditDetails(removed) },
      });
      return removed;
    });
    res.json({ bill });
  } catch (error: unknown) {
    sendError(res, error);
  }
});

export const expenseAttachmentRoutes = router;
