import { STATEMENT_LINES_MAX_CUSTOMERS, getStatementLines, statementInvoiceAmounts } from '../services/customer-statement.service.js';
import { Router } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import type { AuthRequest } from '../middlewares/auth.middleware.js';
import { getAccessContext, getScopedWarehouseId } from '../utils/access.js';
import { maskInvoiceFinancials } from '../utils/customerVisibility.js';
import { DEFAULT_CUSTOMER_NAME, getCanonicalDefaultCustomer, isDefaultCustomerName, mergeDuplicateCustomers } from '../utils/defaultCustomer.js';
import { parsePaginationQuery, setPaginationHeaders } from '../utils/pagination.js';
import { PUBLIC_USER_SELECT } from '../utils/publicUser.js';

const router = Router();
const PAYMENT_EPSILON = 0;
const normalizeCustomerName = (value: string | null | undefined) => String(value || '').trim().toLowerCase();

const normalizeOptionalString = (value: unknown) => {
  const normalized = String(value ?? '').trim();
  return normalized || null;
};

const buildCustomerPayload = (body: any, access: any) => {
  const customerType = String(body?.customerType || 'individual').trim().toLowerCase() === 'company' ? 'company' : 'individual';
  const companyName = normalizeOptionalString(body?.companyName);
  const contactName = normalizeOptionalString(body?.contactName);
  const fallbackName = normalizeOptionalString(body?.name);
  const name = customerType === 'company'
    ? companyName || contactName || fallbackName || ''
    : contactName || fallbackName || '';

  return {
    customerType,
    name,
    customerCategory: normalizeOptionalString(body?.customerCategory),
    companyName,
    contactName,
    phone: normalizeOptionalString(body?.phone),
    country: normalizeOptionalString(body?.country),
    region: normalizeOptionalString(body?.region),
    city: access.isAdmin ? normalizeOptionalString(body?.city) : normalizeOptionalString(access.city),
    address: normalizeOptionalString(body?.address),
    notes: normalizeOptionalString(body?.notes),
  };
};

const findCustomerByNormalizedName = async (name: string, excludeCustomerId?: number) => {
  const normalizedName = normalizeCustomerName(name);
  if (!normalizedName) {
    return null;
  }

  const customers = await prisma.customer.findMany({
    where: {
      name: {
        equals: String(name || '').trim(),
        mode: 'insensitive',
      },
    },
    select: { id: true, name: true },
  });

  return (
    customers.find((customer: { id: number; name: string }) =>
      customer.id !== excludeCustomerId && normalizeCustomerName(customer.name) === normalizedName,
    ) || null
  );
};

const getCustomerSegment = (params: {
  totalInvoiced: number;
  invoiceCount: number;
  averageInvoice: number;
}) => {
  const { totalInvoiced, invoiceCount, averageInvoice } = params;

  if (totalInvoiced >= 10000 || invoiceCount >= 20 || averageInvoice >= 1500) {
    return 'VIP';
  }

  if (totalInvoiced >= 5000 || invoiceCount >= 10 || averageInvoice >= 700) {
    return 'Постоянный';
  }

  if (invoiceCount >= 2 || totalInvoiced >= 1000) {
    return 'Обычный';
  }

  return 'Новый';
};

// `stats` (from buildCustomerInvoiceStats) is only absent when the customer has zero
// invoices in the requested scope, in which case every total is legitimately zero —
// there is no other source of invoice data attached to `customer` at any call site.
const mapCustomerWithTotals = (customer: any) => {
  const stats = customer.invoiceStats;
  const totalInvoiced = Number(stats?.totalInvoiced || 0);
  const totalPaid = Number(stats?.totalPaid || 0);
  const balance = Number(stats?.balance || 0);
  const invoiceCount = Number(stats?.invoiceCount || 0);
  const averageInvoice = invoiceCount > 0 ? totalInvoiced / invoiceCount : 0;

  const { invoiceStats, ...customerData } = customer;
  return {
    ...customerData,
    total_invoiced: totalInvoiced,
    total_paid: totalPaid,
    balance,
    invoice_count: invoiceCount,
    paid_invoice_count: Number(stats?.paidInvoiceCount || 0),
    partial_invoice_count: Number(stats?.partialInvoiceCount || 0),
    unpaid_invoice_count: Number(stats?.unpaidInvoiceCount || 0),
    paid_invoiced_total: Number(stats?.paidInvoicedTotal || 0),
    paid_collected_total: Number(stats?.paidCollectedTotal || 0),
    partial_invoiced_total: Number(stats?.partialInvoicedTotal || 0),
    partial_collected_total: Number(stats?.partialCollectedTotal || 0),
    unpaid_invoiced_total: Number(stats?.unpaidInvoicedTotal || 0),
    average_invoice: averageInvoice,
    customer_segment: getCustomerSegment({ totalInvoiced, invoiceCount, averageInvoice }),
    last_purchase_at: stats?.lastPurchaseAt ? new Date(stats.lastPurchaseAt).toISOString() : null,
    warehouse_names: Array.isArray(stats?.warehouseNames) ? stats.warehouseNames.filter(Boolean) : [],
  };
};

const buildCustomerInvoiceStats = async (customerIds: number[], warehouseId?: number | null) => {
  if (!customerIds.length) {
    return new Map<number, any>();
  }

  const warehouseFilter = warehouseId ? Prisma.sql`AND i.warehouse_id = ${warehouseId}` : Prisma.empty;
  // Never above the invoice total: money over it after a goods return is owed back.
  const appliedPaid = Prisma.sql`LEAST(i.paid_amount + COALESCE(adj.return_adjustment, 0), i.net_amount)`;

  const rows = await prisma.$queryRaw<Array<{
    customerId: number;
    totalInvoiced: unknown;
    totalPaid: unknown;
    balance: unknown;
    invoiceCount: unknown;
    paidInvoiceCount: unknown;
    partialInvoiceCount: unknown;
    unpaidInvoiceCount: unknown;
    paidInvoicedTotal: unknown;
    paidCollectedTotal: unknown;
    partialInvoicedTotal: unknown;
    partialCollectedTotal: unknown;
    unpaidInvoicedTotal: unknown;
    lastPurchaseAt: Date | null;
    warehouseNames: string[] | null;
  }>>`
    SELECT
      i.customer_id AS "customerId",
      COALESCE(SUM(i.net_amount), 0) AS "totalInvoiced",
      COALESCE(SUM(${appliedPaid}), 0) AS "totalPaid",
      COALESCE(SUM(GREATEST(i.net_amount - ${appliedPaid}, 0)), 0) AS "balance",
      COUNT(*) AS "invoiceCount",
      COUNT(*) FILTER (WHERE i.net_amount - ${appliedPaid} <= ${PAYMENT_EPSILON}) AS "paidInvoiceCount",
      COUNT(*) FILTER (
        WHERE ${appliedPaid} > ${PAYMENT_EPSILON}
          AND i.net_amount - ${appliedPaid} > ${PAYMENT_EPSILON}
      ) AS "partialInvoiceCount",
      COUNT(*) FILTER (
        WHERE ${appliedPaid} <= ${PAYMENT_EPSILON}
          AND i.net_amount - ${appliedPaid} > ${PAYMENT_EPSILON}
      ) AS "unpaidInvoiceCount",
      COALESCE(SUM(i.net_amount) FILTER (WHERE i.net_amount - ${appliedPaid} <= ${PAYMENT_EPSILON}), 0) AS "paidInvoicedTotal",
      COALESCE(SUM(${appliedPaid}) FILTER (WHERE i.net_amount - ${appliedPaid} <= ${PAYMENT_EPSILON}), 0) AS "paidCollectedTotal",
      COALESCE(SUM(i.net_amount) FILTER (
        WHERE ${appliedPaid} > ${PAYMENT_EPSILON}
          AND i.net_amount - ${appliedPaid} > ${PAYMENT_EPSILON}
      ), 0) AS "partialInvoicedTotal",
      COALESCE(SUM(${appliedPaid}) FILTER (
        WHERE ${appliedPaid} > ${PAYMENT_EPSILON}
          AND i.net_amount - ${appliedPaid} > ${PAYMENT_EPSILON}
      ), 0) AS "partialCollectedTotal",
      COALESCE(SUM(i.net_amount) FILTER (
        WHERE ${appliedPaid} <= ${PAYMENT_EPSILON}
          AND i.net_amount - ${appliedPaid} > ${PAYMENT_EPSILON}
      ), 0) AS "unpaidInvoicedTotal",
      MAX(i.created_at) AS "lastPurchaseAt",
      ARRAY_REMOVE(ARRAY_AGG(DISTINCT w.name), NULL) AS "warehouseNames"
    FROM invoices i
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(-p.amount), 0) AS return_adjustment
      FROM payments p
      WHERE p.invoice_id = i.id AND p.amount < 0 AND p.reversal_of_id IS NULL
        AND (p.return_id IS NOT NULL OR LOWER(p.method) = 'refund')
    ) adj ON true
    LEFT JOIN warehouses w ON w.id = i.warehouse_id
    WHERE i.cancelled = false
      AND i.customer_id IN (${Prisma.join(customerIds)})
      ${warehouseFilter}
    GROUP BY i.customer_id
  `;

  return new Map(rows.map((row) => [Number(row.customerId), row]));
};

const getCustomerAccess = async (
  access: Awaited<ReturnType<typeof getAccessContext>>,
  customerId: number,
  options?: { requireOwnership?: boolean },
) => {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, createdByUserId: true },
  });

  if (!customer) {
    return { customer: null, allowed: false };
  }

  if (access.isAdmin) {
    return { customer, allowed: true };
  }

  if (!options?.requireOwnership) {
    return { customer, allowed: true };
  }

  return {
    customer,
    allowed: customer.createdByUserId === access.userId,
  };
};

router.get('/', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const defaultCustomer = await getCanonicalDefaultCustomer(prisma, req.user?.id || null);
    const { page, limit, skip } = parsePaginationQuery(req.query, { defaultLimit: 500, maxLimit: 1000 });

    const baseWhere: any = {
      city: access.isAdmin ? undefined : (access.city ?? '__no_city__'),
      OR: [
        { active: true },
        { invoices: { some: {} } },
        { payments: { some: {} } },
        { returns: { some: {} } },
      ],
    };

    const [customers, total] = await Promise.all([
      prisma.customer.findMany({
        where: baseWhere,
        skip,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      prisma.customer.count({ where: baseWhere }),
    ]);

    setPaginationHeaders(res, { page, limit, total });

    const selectedWarehouseId = getScopedWarehouseId(access, req.query.warehouseId || req.query.warehouse_id);
    const statsByCustomerId = await buildCustomerInvoiceStats(customers.map((customer) => customer.id), selectedWarehouseId);
    const mappedCustomers = customers.map((customer) =>
      mapCustomerWithTotals({
        ...customer,
        invoiceStats: statsByCustomerId.get(customer.id),
      })
    );
    mappedCustomers.sort((a: any, b: any) => {
      if (a.id === defaultCustomer?.id) return -1;
      if (b.id === defaultCustomer?.id) return 1;
      return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    });

    const customersToReturn = mappedCustomers
      .filter((customer: any) => customer.id !== defaultCustomer?.id)
      .map((customer: any) => {
        if (access.isAdmin) {
          return customer;
        }

        return {
          ...customer,
          total_invoiced: 0,
          total_paid: 0,
          balance: 0,
          average_invoice: 0,
          paid_invoiced_total: 0,
          paid_collected_total: 0,
          partial_invoiced_total: 0,
          partial_collected_total: 0,
          unpaid_invoiced_total: 0,
          customer_segment: null,
        };
      });

    res.json(customersToReturn);
  } catch (error) {
    next(error);
  }
});

router.post('/', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    // Wrapped in a transaction: mergeCustomerRecords repoints invoices/payments/returns
    // across several tables, and a partial failure mid-merge would desync customer linkage.
    await prisma.$transaction((tx: any) => mergeDuplicateCustomers(tx, req.user?.id || null));
    const payload = buildCustomerPayload(req.body, access);
    const customerName = payload.name;
    if (!customerName) {
      return res.status(400).json({ error: 'Название клиента обязательно' });
    }

    if (isDefaultCustomerName(req.body?.name)) {
      const defaultCustomer = await getCanonicalDefaultCustomer(prisma, req.user?.id || null);
      return res.json(defaultCustomer);
    }

    const duplicateCustomer = await findCustomerByNormalizedName(customerName);
    if (duplicateCustomer) {
      return res.status(400).json({ error: `Клиент с названием "${customerName}" уже существует` });
    }

    const customer = await prisma.customer.create({
      data: {
        ...payload,
        createdByUserId: req.user?.id || null,
      },
    });

    res.status(201).json(customer);
  } catch (error) {
    next(error);
  }
});

router.put('/:id', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    // Wrapped in a transaction: mergeCustomerRecords repoints invoices/payments/returns
    // across several tables, and a partial failure mid-merge would desync customer linkage.
    await prisma.$transaction((tx: any) => mergeDuplicateCustomers(tx, req.user?.id || null));
    const customerId = Number(req.params.id);
    const payload = buildCustomerPayload(req.body, access);
    const customerName = payload.name;
    const { customer: current, allowed } = await getCustomerAccess(access, customerId, { requireOwnership: true });
    if (!current) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }
    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!customerName) {
      return res.status(400).json({ error: 'Название клиента обязательно' });
    }

    // The default customer is looked up by name (getCanonicalDefaultCustomer), not a
    // stable flag — renaming it away would silently detach it from every anonymous-sale
    // invoice that already points at this row, and auto-create a fresh replacement.
    if (isDefaultCustomerName(current.name) && !isDefaultCustomerName(customerName)) {
      return res.status(400).json({ error: `Нельзя переименовать служебного клиента "${DEFAULT_CUSTOMER_NAME}"` });
    }

    if (isDefaultCustomerName(req.body?.name)) {
      const defaultCustomer = await getCanonicalDefaultCustomer(prisma, req.user?.id || null);
      if (defaultCustomer.id !== customerId) {
        return res.status(400).json({ error: `Клиент "${DEFAULT_CUSTOMER_NAME}" уже существует` });
      }
    }

    const duplicateCustomer = await findCustomerByNormalizedName(customerName, customerId);
    if (duplicateCustomer) {
      return res.status(400).json({ error: `Клиент с названием "${customerName}" уже существует` });
    }

    const customer = await prisma.customer.update({
      where: { id: customerId },
      data: payload,
    });
    res.json(customer);
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const customerId = Number(req.params.id);
    const { customer: current, allowed } = await getCustomerAccess(access, customerId, { requireOwnership: true });
    if (!current) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }
    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await prisma.customer.update({
      where: { id: customerId },
      data: { active: false },
    });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.get('/:id/invoices', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const customerId = Number(req.params.id);
    const { page, limit, skip } = parsePaginationQuery(req.query, { defaultLimit: 300, maxLimit: 1000 });
    const { customer, allowed } = await getCustomerAccess(access, customerId);
    if (!customer) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }
    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const where = {
      customerId,
      cancelled: false,
      warehouseId: access.isAdmin ? undefined : (access.warehouseId ?? -1),
      userId: access.isAdmin ? undefined : (access.userId ?? -1),
    };

    const [invoices, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: {
          items: { include: { product: true } },
          payments: {
            include: { user: { select: PUBLIC_USER_SELECT } },
            orderBy: { createdAt: 'desc' },
          },
          returns: {
            include: { user: { select: PUBLIC_USER_SELECT }, items: { include: { invoiceItem: true } } },
            orderBy: { createdAt: 'desc' },
          },
          warehouse: true,
          user: { select: PUBLIC_USER_SELECT },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.invoice.count({ where }),
    ]);

    setPaginationHeaders(res, { page, limit, total });

    if (access.isAdmin) {
      return res.json(invoices);
    }

    res.json(invoices.map(maskInvoiceFinancials));
  } catch (error) {
    next(error);
  }
});

router.get('/:id/payments', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const customerId = Number(req.params.id);
    const { page, limit, skip } = parsePaginationQuery(req.query, { defaultLimit: 300, maxLimit: 1000 });
    const { customer, allowed } = await getCustomerAccess(access, customerId);
    if (!customer) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }
    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // A cancelled invoice is annulled: no money movement of its own is shown.
    const where = {
      customerId,
      OR: [{ invoiceId: null }, { invoice: { cancelled: false } }],
      invoice: access.isAdmin ? undefined : { warehouseId: access.warehouseId ?? -1, userId: access.userId ?? -1 },
    };

    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        include: {
          user: { select: PUBLIC_USER_SELECT },
          invoice: true,
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.payment.count({ where }),
    ]);

    setPaginationHeaders(res, { page, limit, total });

    res.json(
      payments.map((p: any) => {
        const { invoice, user, ...rest } = p;
        return {
          ...rest,
          amount: access.isAdmin ? p.amount : 0,
          staff_name: user?.username || '—',
        };
      }),
    );
  } catch (error) {
    next(error);
  }
});

router.get('/:id/returns', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const customerId = Number(req.params.id);
    const { page, limit, skip } = parsePaginationQuery(req.query, { defaultLimit: 300, maxLimit: 1000 });
    const { customer, allowed } = await getCustomerAccess(access, customerId);
    if (!customer) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }
    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const where = {
      customerId,
      invoice: { cancelled: false, ...(access.isAdmin ? {} : { warehouseId: access.warehouseId ?? -1 }) },
    };

    const [returns, total] = await Promise.all([
      prisma.return.findMany({
        where,
        include: {
          user: { select: PUBLIC_USER_SELECT },
          invoice: true,
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.return.count({ where }),
    ]);

    setPaginationHeaders(res, { page, limit, total });

    res.json(
      returns.map((r: any) => {
        const { invoice, user, ...rest } = r;
        return {
          ...rest,
          totalValue: access.isAdmin ? r.totalValue : 0,
          staff_name: user?.username || '—',
        };
      }),
    );
  } catch (error) {
    next(error);
  }
});

// Invoice lines of many customers at once (?ids=1,2,3&warehouseId=): the debts page and its
// act load them in one request instead of one per customer. Administrators only — acts and
// the debts page are an administrator's documents.
router.get('/statement-lines', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    if (!access.isAdmin) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const ids = [...new Set(String(req.query.ids || '').split(',').map(Number))].filter(
      (id) => Number.isSafeInteger(id) && id > 0,
    );
    if (ids.length > STATEMENT_LINES_MAX_CUSTOMERS) {
      return res.status(400).json({ error: `Не больше ${STATEMENT_LINES_MAX_CUSTOMERS} клиентов за запрос` });
    }
    if (!ids.length) {
      return res.json({});
    }
    const warehouseId = getScopedWarehouseId(access, req.query.warehouseId || req.query.warehouse_id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await getStatementLines(ids, warehouseId));
  } catch (error) {
    next(error);
  }
});

router.get('/:id/history', async (req: AuthRequest, res, next) => {
  try {
    const access = await getAccessContext(req);
    const customerId = Number(req.params.id);
    const { page, limit, skip } = parsePaginationQuery(req.query, { defaultLimit: 300, maxLimit: 1000 });
    const { customer, allowed } = await getCustomerAccess(access, customerId);
    if (!customer) {
      return res.status(404).json({ error: 'Клиент не найден' });
    }
    if (!allowed) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // A non-admin is always held to their own warehouse; an administrator may narrow the
    // statement to the warehouse they are looking at, so it matches the debts screen.
    const warehouseId = getScopedWarehouseId(access, req.query.warehouseId || req.query.warehouse_id);
    const where = {
      customerId,
      cancelled: false,
      ...(warehouseId ? { warehouseId } : {}),
    };

    const [invoices, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: {
          items: { include: { product: true } },
          payments: {
            include: { user: { select: PUBLIC_USER_SELECT } },
            orderBy: { createdAt: 'desc' },
          },
          returns: {
            include: { user: { select: PUBLIC_USER_SELECT } },
            orderBy: { createdAt: 'desc' },
          },
          warehouse: true,
          user: { select: PUBLIC_USER_SELECT },
        },
        skip,
        take: limit,
        // id breaks createdAt ties so paging through a long history never skips a row.
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      prisma.invoice.count({ where }),
    ]);

    setPaginationHeaders(res, { page, limit, total });

    const history = invoices.map((invoice: any) => ({
      ...invoice,
      ...statementInvoiceAmounts(invoice),
      paymentEvents: (invoice.payments || []).map((payment: any) => ({
        id: payment.id,
        amount: payment.amount,
        method: payment.method,
        returnId: payment.returnId,
        reversalOfId: payment.reversalOfId,
        createdAt: payment.createdAt,
        staff_name: payment.user?.username || '—',
      })),
      returnEvents: (invoice.returns || []).map((itemReturn: any) => ({
        id: itemReturn.id,
        totalValue: itemReturn.totalValue,
        refundedAmount: itemReturn.refundedAmount,
        debtReduction: itemReturn.debtReduction,
        creditAmount: itemReturn.creditAmount,
        reason: itemReturn.reason,
        createdAt: itemReturn.createdAt,
        staff_name: itemReturn.user?.username || '—',
        items: (itemReturn.items || []).map((line: any) => ({
          productName: line.invoiceItem?.productNameSnapshot || `Строка #${line.invoiceItemId}`,
          quantity: line.quantity,
          sellingPrice: line.sellingPrice,
          totalValue: line.totalValue,
          itemDiscount: line.itemDiscount,
          allocatedOrderDiscount: line.allocatedOrderDiscount,
        })),
      })),
    }));

    res.json(access.isAdmin ? history : history.map(maskInvoiceFinancials));
  } catch (error) {
    next(error);
  }
});

export default router;
