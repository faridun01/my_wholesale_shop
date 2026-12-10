import { Router, type Response } from 'express';
import type { AuthRequest } from '../middlewares/auth.middleware.js';
import {
  PORTAL_EXPORT_MAX_LINES,
  getPortalInvoice,
  getPortalLines,
  getPortalSummary,
  type PortalFilter,
} from '../services/customer-statement.service.js';
import { parsePaginationQuery, setPaginationHeaders } from '../utils/pagination.js';

/**
 * Customer-portal endpoints. Everything here is scoped to the customer the signed-in
 * account is linked to (req.user.customerId); an id from the request is never trusted.
 * Figures, filters and paging are done by the database, so the cost does not grow with
 * the length of the customer's history.
 */
const router = Router();

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = new Set(['all', 'debt', 'paid']);
// A page for the list; the PDF asks in the largest pages to stay within the rate limit.
const LIST_PAGE = { defaultLimit: 50, maxLimit: 1000 };

/** The linked customer's id, or a 403 already sent. */
const linkedCustomerId = (req: AuthRequest, res: Response) => {
  if (String(req.user?.role || '').toUpperCase() !== 'CUSTOMER') {
    res.status(403).json({ error: 'Forbidden' });
    return null;
  }
  const customerId = Number(req.user?.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0) {
    res.status(403).json({ error: 'Учётная запись не привязана к клиенту. Обратитесь к администратору.' });
    return null;
  }
  return customerId;
};

/** The filter from the query string, or a 400 already sent. */
const parseFilter = (req: AuthRequest, res: Response): PortalFilter | null => {
  const from = req.query.from ? String(req.query.from) : undefined;
  const to = req.query.to ? String(req.query.to) : undefined;
  const status = String(req.query.status || 'all');
  const warehouseRaw = req.query.warehouseId ? Number(req.query.warehouseId) : null;
  if ([from, to].some((day) => day !== undefined && !DATE.test(day)) || (from && to && from > to)) {
    res.status(400).json({ error: 'Период задаётся датами ГГГГ-ММ-ДД, «с» не позже «по»' });
    return null;
  }
  if (!STATUSES.has(status)) {
    res.status(400).json({ error: 'Неизвестный фильтр' });
    return null;
  }
  if (warehouseRaw !== null && (!Number.isSafeInteger(warehouseRaw) || warehouseRaw <= 0)) {
    res.status(400).json({ error: 'Неизвестный склад' });
    return null;
  }
  return { from, to, status: status as PortalFilter['status'], warehouseId: warehouseRaw };
};

const noStore = (res: Response) => res.setHeader('Cache-Control', 'private, no-store');

/** Debt today, the filter's totals and the counts for the status chips. */
router.get('/statement/summary', async (req: AuthRequest, res, next) => {
  try {
    const customerId = linkedCustomerId(req, res);
    if (!customerId) return;
    const filter = parseFilter(req, res);
    if (!filter) return;
    const summary = await getPortalSummary(customerId, filter);
    if (!summary) return res.status(404).json({ error: 'Клиент не найден' });
    noStore(res);
    res.json({ ...summary, exportMaxLines: PORTAL_EXPORT_MAX_LINES });
  } catch (error) {
    next(error);
  }
});

/** A page of the filtered invoice lines, newest first (X-Has-More / X-Total-Count headers). */
router.get('/statement/lines', async (req: AuthRequest, res, next) => {
  try {
    const customerId = linkedCustomerId(req, res);
    if (!customerId) return;
    const filter = parseFilter(req, res);
    if (!filter) return;
    const { page, limit, skip } = parsePaginationQuery(req.query, LIST_PAGE);
    const { rows, total } = await getPortalLines(customerId, filter, { skip, take: limit });
    setPaginationHeaders(res, { page, limit, total });
    noStore(res);
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

/** One of the customer's own invoices with goods, payments and returns. */
router.get('/invoices/:id', async (req: AuthRequest, res, next) => {
  try {
    const customerId = linkedCustomerId(req, res);
    if (!customerId) return;
    const invoiceId = Number(req.params.id);
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0) return res.status(400).json({ error: 'Invalid id' });
    const invoice = await getPortalInvoice(customerId, invoiceId);
    // Another customer's invoice is "not found", not "forbidden": its existence is not disclosed.
    if (!invoice) return res.status(404).json({ error: 'Накладная не найдена' });
    noStore(res);
    res.json(invoice);
  } catch (error) {
    next(error);
  }
});

export default router;
