import { Router } from 'express';
import type { AuthRequest } from '../middlewares/auth.middleware.js';
import { getCustomerPortalStatement } from '../services/customer-statement.service.js';

/**
 * Customer-portal endpoints. Everything here is scoped to the customer the signed-in
 * account is linked to (req.user.customerId); an id from the request is never trusted.
 */
const router = Router();

const isCustomerAccount = (req: AuthRequest) => String(req.user?.role || '').toUpperCase() === 'CUSTOMER';

router.get('/statement', async (req: AuthRequest, res, next) => {
  try {
    if (!isCustomerAccount(req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const customerId = Number(req.user?.customerId);
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return res.status(403).json({ error: 'Учётная запись не привязана к клиенту. Обратитесь к администратору.' });
    }

    const statement = await getCustomerPortalStatement(customerId);
    if (!statement) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.json(statement);
  } catch (error) {
    next(error);
  }
});

export default router;
