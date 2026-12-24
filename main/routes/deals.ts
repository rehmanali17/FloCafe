/** Read API for deal contents. Deals are created and edited through the product endpoints. */
import { Router, Request, Response } from 'express';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { getDealDefinition, isDealProduct, listDealDefinitions } from '../services/deals';

const router = Router();

router.get('/', requirePermission('catalog.view'), (_req: Request, res: Response) => {
  try {
    res.json({ deals: listDealDefinitions(getDatabase()) });
  } catch (error: unknown) {
    console.error('[API] Internal error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:productId', requirePermission('catalog.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const productId = String(req.params.productId);
    if (!isDealProduct(db, productId)) return res.status(404).json({ error: 'Deal not found' });
    res.json({ deal: getDealDefinition(db, productId) });
  } catch (error: unknown) {
    console.error('[API] Internal error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export const dealRoutes = router;
