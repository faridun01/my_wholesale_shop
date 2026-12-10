import { Router } from 'express';
import { operationKey } from '../utils/financial-operation.js';
import prisma from '../db/prisma.js';
import { InvoiceService } from '../services/invoice.service.js';
import { getInvoiceHistory } from '../services/invoice-history.service.js';
import { AuditService } from '../services/audit.service.js';
import { AuthRequest } from '../middlewares/auth.middleware.js';
import { ensureWarehouseAccess, getAccessContext, getScopedWarehouseId } from '../utils/access.js';
import { isDefaultCustomerName } from '../utils/defaultCustomer.js';
import { parsePaginationQuery, setPaginationHeaders } from '../utils/pagination.js';
import { getLineCost, getInvoiceLineRevenues } from './reports.helpers.js';
import { buildInvoiceListSql, buildInvoiceListWhere, sanitizeInvoiceCreatePayload } from './invoices.helpers.js';
import { PUBLIC_USER_SELECT } from '../utils/publicUser.js';
import { publishCashEvent } from '../services/cash-events.js';
import { addMoney, assertNoTaxPayload, balancePaidAmount, goodsReturnPaymentAdjustments, isGoodsReturnPaymentAdjustment } from '../utils/financial.js';

const router = Router();

export const SALE_CUSTOMER_REQUIRED_ERROR = 'Выберите клиента: продажа без клиента не оформляется';

/**
 * Every sale names a real customer. A sale filed under the service customer
 * ("Без названия") would hold a debt that no customer list, debts page, act or dashboard
 * shows, so it is refused — on a new sale and when an invoice is edited alike.
 */
const resolveSaleCustomer = async (raw: unknown): Promise<{ id: number } | { error: string }> => {
  const customerId = Number(raw);
  if (!Number.isSafeInteger(customerId) || customerId <= 0) return { error: SALE_CUSTOMER_REQUIRED_ERROR };
  const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { id: true, name: true, active: true } });
  if (!customer || !customer.active) return { error: 'Клиент не найден' };
  if (isDefaultCustomerName(customer.name)) return { error: SALE_CUSTOMER_REQUIRED_ERROR };
  return { id: customer.id };
};

// Every successful change to invoices (sale, edit, return, cancellation) tells the open
// pages to reload — after the response, so only committed changes are announced.
router.use((req: AuthRequest, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.on('finish', () => {
      if (res.statusCode < 400 && req.user?.id) {
        publishCashEvent({ type: 'invoice_changed', userId: req.user.id, username: req.user.username });
      }
    });
  }
  next();
});

const isAdminRequest = (req: AuthRequest) => String(req.user?.role || '').toUpperCase() === 'ADMIN';
// A user with the canCancelInvoices grant (Settings → Users → "Может отменять
// накладные") may cancel/delete invoices in their own warehouse without being a
// full admin — this flag exists on the User model and is set via the admin UI
// specifically for this, but neither route was actually reading it (both endpoints
// hard-required ADMIN), so granting it had no effect at all until now.
const canCancelRequest = (req: AuthRequest) => isAdminRequest(req) || Boolean(req.user?.canCancelInvoices);
const canAccessInvoice = (
  access: Awaited<ReturnType<typeof getAccessContext>>,
  invoiceMeta: { warehouseId: number | null; userId: number | null },
) => access.isAdmin || (ensureWarehouseAccess(access, invoiceMeta.warehouseId) && invoiceMeta.userId === access.userId);

router.get('/', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const warehouseId = getScopedWarehouseId(access, req.query.warehouseId);
    const { page, limit, skip } = parsePaginationQuery(req.query, { defaultLimit: 500, maxLimit: 1000 });
    const where = buildInvoiceListWhere(access, warehouseId, req.query as Record<string, unknown>);
    const listSql = buildInvoiceListSql(where, req.query as Record<string, unknown>);
    const [pageRows, countRows] = await Promise.all([
      prisma.$queryRaw<{ id: number }[]>(listSql.pageIds(limit, skip)),
      prisma.$queryRaw<{ total: number }[]>(listSql.count),
    ]);
    const pageIds = pageRows.map((row) => row.id);
    const total = countRows[0]?.total ?? 0;

    // saleAllocations (real per-batch cost) are only pulled for admins, since they're
    // the only ones who see totalProfit below — avoids the extra join for every
    // regular staff request against this hot, paginated list.
    const invoices = pageIds.length
      ? await prisma.invoice.findMany({
          where: { id: { in: pageIds } },
          include: {
            customer: true,
            user: { select: PUBLIC_USER_SELECT },
            items: access.isAdmin
              ? { include: { saleAllocations: { select: { quantity: true, batch: { select: { costPrice: true } } } } } }
              : true,
            returns: access.isAdmin
              ? { select: { items: { select: { invoiceItemId: true } } } }
              : false,
            payments: { select: { amount: true, method: true, returnId: true, reversalOfId: true } },
          },
        })
      : [];
    const pagePosition = new Map(pageIds.map((id, index) => [id, index]));
    invoices.sort((a, b) => pagePosition.get(a.id)! - pagePosition.get(b.id)!);

    setPaginationHeaders(res, { page, limit, total });

    res.json(
      invoices.map((inv: any) => {
        // Same revenue/cost methodology as the Reports "Прибыль" endpoint
        // (proportional net revenue per line + real batch-allocation cost), so an
        // invoice's profit never disagrees depending on which screen shows it.
        const revenues = access.isAdmin ? getInvoiceLineRevenues(inv) : [];
        const totalProfit = access.isAdmin
          ? inv.items.reduce((sum: number, item: any, index: number) => addMoney(sum, revenues[index], -getLineCost(item)), 0)
          : undefined;
        const { returns: _returns, ...invoiceData } = inv;
        const payments = Array.isArray(inv.payments) ? inv.payments : [];
        const returnPaymentAdjustments = goodsReturnPaymentAdjustments(payments);

        return {
          ...invoiceData,
          grossPaidAmount: addMoney(...payments.filter((payment: any) => Number(payment.amount) > 0).map((payment: any) => payment.amount)),
          moneyRefundedAmount: -addMoney(...payments.filter((payment: any) => Number(payment.amount) < 0 && !payment.reversalOfId && !isGoodsReturnPaymentAdjustment(payment)).map((payment: any) => payment.amount)),
          returnPaymentAdjustments,
          balancePaidAmount: balancePaidAmount(payments, inv.paidAmount),
          customer_name: inv.customerNameSnapshot || inv.customer?.name || 'Клиент',
          staff_name: inv.user?.username || '—',
          totalProfit,
        };
      }),
    );
  } catch (error) {
    next(error);
  }
});

// Totals behind the sales list's header and staff filter: the list itself only
// carries the page being viewed.
router.get('/list-meta', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const warehouseId = getScopedWarehouseId(access, req.query.warehouseId);
    const where = buildInvoiceListWhere(access, warehouseId, {});
    const groups = await prisma.invoice.groupBy({ by: ['userId'], where: where as any, _count: { _all: true } });
    const staff = groups.length
      ? await prisma.user.findMany({
          where: { id: { in: groups.map((group) => group.userId) } },
          select: { id: true, username: true },
          orderBy: { username: 'asc' },
        })
      : [];

    res.json({ total: groups.reduce((sum, group) => sum + group._count._all, 0), staff });
  } catch (error) {
    next(error);
  }
});

router.get('/:id', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const invoiceMeta = await prisma.invoice.findUnique({
      where: { id: Number(req.params.id) },
      select: { warehouseId: true, userId: true },
    });
    if (!invoiceMeta) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!canAccessInvoice(access, invoiceMeta)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const invoice = await InvoiceService.getInvoiceDetails(Number(req.params.id));
    res.json(invoice);
  } catch (error) {
    next(error);
  }
});

router.get('/:id/history', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const invoiceId = Number(req.params.id);
    const invoiceMeta = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { warehouseId: true, userId: true },
    });
    if (!invoiceMeta) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!canAccessInvoice(access, invoiceMeta)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    res.json(await getInvoiceHistory(invoiceId));
  } catch (error) {
    next(error);
  }
});

router.post('/', async (req: AuthRequest, res, next) => {
  try {
    assertNoTaxPayload(req.body);
    const access = await getAccessContext(req);
    const userId = req.user!.id;
    const warehouseId = access.isAdmin ? Number(req.body.warehouseId) : access.warehouseId;
    if (!warehouseId) {
      return res.status(400).json({ error: 'Warehouse ID is required' });
    }

    const saleCustomer = await resolveSaleCustomer(req.body.customerId);
    if ('error' in saleCustomer) {
      return res.status(400).json({ error: saleCustomer.error });
    }
    const customerId = saleCustomer.id;

    const invoice = await InvoiceService.createInvoice({
      ...sanitizeInvoiceCreatePayload(req.body, access.isAdmin),
      idempotencyKey: operationKey(req.body.idempotencyKey),
      customerId,
      userId,
      warehouseId,
    });
    // Money taken with the sale: the cash pages update at once, as for a separate payment.
    if (Number(invoice?.paidAmount || 0) > 0) {
      publishCashEvent({ type: 'payment_accepted', userId, username: req.user?.username, amount: addMoney(invoice.paidAmount) });
    }
    res.status(201).json(invoice);
  } catch (error) {
    if (error instanceof Error) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.put('/:id', async (req: AuthRequest, res, next) => {
  try {
    assertNoTaxPayload(req.body);
    const access = await getAccessContext(req);
    const invoiceId = Number(req.params.id);
    const invoiceMeta = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { warehouseId: true, userId: true },
    });
    if (!invoiceMeta) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!access.isAdmin && Number(invoiceMeta.userId || 0) !== Number(access.userId || 0)) {
      return res.status(403).json({ error: 'Можно редактировать только свои накладные' });
    }
    if (!canAccessInvoice(access, invoiceMeta)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const saleCustomer = await resolveSaleCustomer(req.body.customerId);
    if ('error' in saleCustomer) {
      return res.status(400).json({ error: saleCustomer.error });
    }
    const customerId = saleCustomer.id;

    const hasItemsUpdate = Array.isArray(req.body.items);
    const invoice = hasItemsUpdate
      ? await InvoiceService.updateInvoice(invoiceId, {
          customerId,
          userId: req.user!.id,
          isAdmin: access.isAdmin,
          items: req.body.items,
          discount: req.body.discount,
        })
      : await InvoiceService.reassignCustomer(invoiceId, customerId, req.user!.id);
    res.json(invoice);
  } catch (error) {
    if (error instanceof Error) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/:id/cancel', async (req: AuthRequest, res, next) => {
  try {
    if (!canCancelRequest(req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const access = await getAccessContext(req);
    const invoiceMeta = await prisma.invoice.findUnique({
      where: { id: Number(req.params.id) },
      select: { warehouseId: true },
    });
    if (!invoiceMeta) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!access.isAdmin && !ensureWarehouseAccess(access, invoiceMeta.warehouseId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const userId = req.user!.id;
    const invoiceId = Number(req.params.id);
    // Only a full admin may force past the payment/return safety guard — a
    // canCancelInvoices grant covers ordinary cancellation, not overriding it.
    const force = access.isAdmin && String(req.query.force || '').toLowerCase() === 'true';
    const result = await InvoiceService.cancelInvoice(invoiceId, userId, { force });

    await AuditService.log({
      userId,
      action: 'CANCEL_INVOICE',
      entity: 'Invoice',
      entityId: invoiceId,
      ipAddress: req.ip,
      details: { forced: force },
    });

    res.json(result);
  } catch (error) {
    if (error instanceof Error) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.post('/:id/return', async (req: AuthRequest, res, next) => {
  try {
    assertNoTaxPayload(req.body);
    const access = await getAccessContext(req);
    const invoiceMeta = await prisma.invoice.findUnique({
      where: { id: Number(req.params.id) },
      select: { warehouseId: true, userId: true },
    });
    if (!invoiceMeta) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (!canAccessInvoice(access, invoiceMeta)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const userId = req.user!.id;
    const result = await InvoiceService.returnItems(Number(req.params.id), {
      ...req.body,
      idempotencyKey: req.body.idempotencyKey ?? req.body.idempotency_key,
      userId,
    });
    res.json(result);
  } catch (error) {
    if (error instanceof Error) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

router.delete('/:id', async (req: AuthRequest, res, next) => {
  try {
    if (!canCancelRequest(req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const access = await getAccessContext(req);

    const invoiceId = Number(req.params.id);
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { id: true, cancelled: true, warehouseId: true },
    });

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    if (!access.isAdmin && !ensureWarehouseAccess(access, invoice.warehouseId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!invoice.cancelled) {
      // Only a full admin may force past the payment/return safety guard — a
      // canCancelInvoices grant covers ordinary cancellation, not overriding it.
      const force = access.isAdmin && String(req.query.force || '').toLowerCase() === 'true';
      await InvoiceService.cancelInvoice(invoiceId, req.user!.id, { force });
    }

    res.json({ success: true });
  } catch (error) {
    if (error instanceof Error) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

export default router;
