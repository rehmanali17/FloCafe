/**
 * Catering events API. Reading needs `events.view`; creating, editing and changing status need
 * `events.manage`. Taking a payment also needs the POS sale permissions it exercises
 * (`orders.create`, `bills.generate`, `payments.take`); cash follows the POS shift rules.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { getDatabase, getSettingValue, withTxn } from '../db';
import { hasPermission, requirePermission } from '../services/authorization';
import { recordAudit, recordStandaloneAudit } from '../services/audit-log';
import {
  EventError,
  createEvent,
  getEvent,
  listEvents,
  setEventStatus,
  updateEvent,
} from '../services/events';
import { takeEventPayment } from '../services/event-payments';
import { fromMinorUnits } from '../services/audit-amount';

const router = Router();

interface AuthedRequest extends Request {
  user?: { userId?: string };
}

const actor = (req: Request) => String((req as AuthedRequest).user?.userId || '');

function sendError(res: Response, error: unknown): void {
  const details = error as { statusCode?: unknown; message?: unknown; code?: unknown };
  const status = Number.isInteger(details.statusCode) ? (details.statusCode as number) : 500;
  if (status >= 500 && status !== 502) console.error('[API] Internal error:', error);
  res.status(status).json({
    error: status >= 500 && status !== 502 ? 'Internal server error' : details.message,
    ...(typeof details.code === 'string' && details.code ? { code: details.code } : {}),
  });
}

function requireAll(...permissions: Parameters<typeof hasPermission>[1][]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const userId = actor(req);
    if (!userId) {
      sendError(res, new EventError('Authentication required', 401, 'authentication_required'));
      return;
    }
    if (!permissions.every((permission) => hasPermission(userId, permission))) {
      sendError(res, new EventError('Insufficient permissions', 403, 'permission_denied'));
      return;
    }
    next();
  };
}

const requireManage = requireAll('events.view', 'events.manage');

router.get('/', requirePermission('events.view'), (req: Request, res: Response) => {
  try {
    res.json({
      events: listEvents(getDatabase(), {
        from: req.query.from,
        to: req.query.to,
        status: req.query.status,
      }),
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/:id', requirePermission('events.view'), (req: Request, res: Response) => {
  try {
    res.json({ event: getEvent(getDatabase(), String(req.params.id)) });
  } catch (error) {
    sendError(res, error);
  }
});

/** The event plus the store details a quotation, invoice or prep sheet prints in its header. */
router.get('/:id/document', requirePermission('events.view'), (req: Request, res: Response) => {
  try {
    res.json({
      business: {
        name: getSettingValue('business_name') ?? '',
        address: getSettingValue('business_address') || getSettingValue('address') || '',
        phone: getSettingValue('business_phone') || getSettingValue('phone') || '',
      },
      event: getEvent(getDatabase(), String(req.params.id)),
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/', requireManage, (req: Request, res: Response) => {
  try {
    const event = withTxn(() => {
      const created = createEvent(getDatabase(), req.body || {}, actor(req));
      recordAudit({
        action: 'event.created',
        entityId: created.id,
        entityName: `${created.event_number} ${created.title}`,
        details: { event_date: created.event_date, guest_count: created.guest_count },
      });
      return created;
    });
    res.status(201).json({ event });
  } catch (error) {
    sendError(res, error);
  }
});

router.patch('/:id', requireManage, (req: Request, res: Response) => {
  try {
    const event = withTxn(() => {
      const updated = updateEvent(getDatabase(), String(req.params.id), req.body || {});
      recordAudit({
        action: 'event.updated',
        entityId: updated.id,
        entityName: `${updated.event_number} ${updated.title}`,
        details: { fields: Object.keys(req.body || {}) },
      });
      return updated;
    });
    res.json({ event });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/status', requireManage, (req: Request, res: Response) => {
  try {
    const event = withTxn(() => {
      const body = req.body || {};
      const updated = setEventStatus(
        getDatabase(),
        String(req.params.id),
        body.status,
        body.reason,
      );
      recordAudit({
        action: 'event.status_changed',
        entityId: updated.id,
        entityName: `${updated.event_number} ${updated.title}`,
        details: { status: updated.status, ...(body.reason ? { reason: body.reason } : {}) },
      });
      return updated;
    });
    res.json({ event });
  } catch (error) {
    sendError(res, error);
  }
});

router.post(
  '/:id/payments',
  requireAll('events.view', 'events.manage', 'orders.create', 'bills.generate', 'payments.take'),
  async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { event, replayed } = await takeEventPayment(
        req,
        id,
        req.body || {},
        actor(req),
        req.get('Idempotency-Key')?.trim().slice(0, 128) || null,
      );
      if (!replayed) {
        const latest = event.payments[event.payments.length - 1];
        recordStandaloneAudit({
          action: 'event.paid',
          entityId: event.id,
          entityName: `${event.event_number} ${event.title}`,
          amount: latest ? fromMinorUnits(latest.amount_minor) : null,
          details: { kind: latest?.kind, method: latest?.method_name, order_id: latest?.order_id },
        });
      }
      res.status(replayed ? 200 : 201).json({ event });
    } catch (error) {
      sendError(res, error);
    }
  },
);

export const eventRoutes = router;
