import { Router } from 'express';
import { HttpError, requireRole } from '@shopflow/service-kit';
import { z } from 'zod';

const AdjustmentBody = z.object({
  delta: z.number().int(),
  reason: z.enum(['RECEIVED', 'DAMAGED', 'CORRECTION']),   // SALE is system-only
  note: z.string().max(500).optional(),
}).strict();

export function inventoryRoutes({ getStockLevel, adjustStock }) {
  const router = Router();
  router.use('/admin/inventory', requireRole('ops', 'admin'));

  router.get('/admin/inventory/:sku', async (req, res) => {
    res.json(await getStockLevel(req.params.sku));
  });

  router.post('/admin/inventory/:sku/adjustments', async (req, res) => {
    const parsed = AdjustmentBody.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'invalid request body', {
        errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const level = await adjustStock({
      sku: req.params.sku,
      ...parsed.data,
      actor: req.principal.subject,     // audit: who changed the stock
      context: req.context,
    });
    res.status(201).json(level);
  });

  return router;
}
