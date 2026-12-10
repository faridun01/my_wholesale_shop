import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.js';
import { buildCreatedAtRange } from '../routes/reports.helpers.js';
import { addMoney, balancePaidAmount, decimal, discountAmount } from '../utils/financial.js';

/**
 * The amounts a reconciliation statement shows for one invoice. One definition for the
 * staff history and the customer portal, and the same rule as the customer list's
 * aggregates (customers.routes buildCustomerInvoiceStats): money counted toward the invoice
 * is every payment except goods-return adjustments.
 * balancePaidAmount is that raw sum and can exceed netAmount after a goods return (the
 * excess is owed back); a statement shows min(balancePaidAmount, netAmount) as «Оплачено»
 * (frontend utils/customerStatement buildStatementRow). invoiceBalance is never negative.
 */
export const statementInvoiceAmounts = (invoice: {
  totalAmount: unknown;
  discount: unknown;
  netAmount: unknown;
  paidAmount: unknown;
  payments?: Array<{ amount: unknown }>;
}) => {
  const paidTowardBalance = balancePaidAmount(invoice.payments || [], invoice.paidAmount);
  return {
    saleBasisAmount: addMoney(invoice.totalAmount, -discountAmount(invoice.totalAmount, invoice.discount)),
    invoiceBalance: Math.max(0, decimal(invoice.netAmount || 0).minus(decimal(paidTowardBalance)).toNumber()),
    grossPaidAmount: addMoney(
      ...(invoice.payments || []).filter((payment) => Number(payment.amount) > 0).map((payment) => payment.amount),
    ),
    balancePaidAmount: paidTowardBalance,
  };
};

// ---------------------------------------------------------------------------------------
// Customer portal. Everything is computed and filtered in the database and the invoice
// list is paged, so the portal costs the same for a customer with ten invoices or ten
// thousand. Only what the customer may see is selected: no cost prices, no staff accounts.
// ---------------------------------------------------------------------------------------

export type PortalStatusFilter = 'all' | 'debt' | 'paid';

export type PortalFilter = {
  /** YYYY-MM-DD, inclusive, server time zone (like the reports). */
  from?: string;
  to?: string;
  status: PortalStatusFilter;
  warehouseId?: number | null;
};

/** The most invoice lines one PDF statement is built from; a longer one asks for a shorter period. */
export const PORTAL_EXPORT_MAX_LINES = 3000;

// Money applied to an invoice, as in the customer list (customers.routes): every payment
// except goods-return adjustments, never above the invoice total, never below zero.
const APPLIED = Prisma.sql`GREATEST(LEAST(i.paid_amount + COALESCE(adj.return_adjustment, 0), GREATEST(i.net_amount, 0)), 0)`;
const AMOUNT = Prisma.sql`GREATEST(i.net_amount, 0)`;
const RETURNED = Prisma.sql`GREATEST(i.returned_amount, COALESCE((SELECT SUM(r.total_value) FROM returns r WHERE r.invoice_id = i.id), 0), 0)`;

const STATUS_SQL: Record<PortalStatusFilter, Prisma.Sql> = {
  all: Prisma.empty,
  debt: Prisma.sql`AND ${AMOUNT} - ${APPLIED} > 0`,
  paid: Prisma.sql`AND ${AMOUNT} - ${APPLIED} <= 0`,
};

/** The customer's non-cancelled invoices within the period and warehouse (no status). */
const portalScope = (customerId: number, filter: Omit<PortalFilter, 'status'>) => {
  const range = filter.from || filter.to ? buildCreatedAtRange({ start: filter.from, end: filter.to }) : null;
  return Prisma.sql`
    FROM invoices i
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(-p.amount), 0) AS return_adjustment
      FROM payments p
      WHERE p.invoice_id = i.id AND p.amount < 0 AND p.reversal_of_id IS NULL
        AND (p.return_id IS NOT NULL OR LOWER(p.method) = 'refund')
    ) adj ON true
    WHERE i.customer_id = ${customerId}
      AND i.cancelled = false
      ${range?.gte ? Prisma.sql`AND i.created_at >= ${range.gte}` : Prisma.empty}
      ${range?.lte ? Prisma.sql`AND i.created_at <= ${range.lte}` : Prisma.empty}
      ${filter.warehouseId ? Prisma.sql`AND i.warehouse_id = ${filter.warehouseId}` : Prisma.empty}
  `;
};

type TotalsRow = { count: number; amount: unknown; paid: unknown; returned: unknown; balance: unknown };
const toTotals = (row?: TotalsRow) => ({
  count: Number(row?.count || 0),
  amount: addMoney(row?.amount ?? 0),
  paid: addMoney(row?.paid ?? 0),
  returned: addMoney(row?.returned ?? 0),
  balance: addMoney(row?.balance ?? 0),
});

const totalsOf = async (customerId: number, filter: PortalFilter) => {
  const [row] = await prisma.$queryRaw<TotalsRow[]>`
    SELECT COUNT(*)::int AS count,
      COALESCE(SUM(${AMOUNT}), 0) AS amount,
      COALESCE(SUM(${APPLIED}), 0) AS paid,
      COALESCE(SUM(${RETURNED}), 0) AS returned,
      COALESCE(SUM(${AMOUNT} - ${APPLIED}), 0) AS balance
    ${portalScope(customerId, filter)}
    ${STATUS_SQL[filter.status]}
  `;
  return toTotals(row);
};

/**
 * The customer's figures: the whole debt today (all invoices), and for the chosen filter
 * its totals and how many invoices each status chip would show.
 */
export async function getPortalSummary(customerId: number, filter: PortalFilter) {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, phone: true, companyName: true },
  });
  if (!customer) return null;

  const [overall, period, [counts], warehouses] = await Promise.all([
    totalsOf(customerId, { status: 'all' }),
    totalsOf(customerId, filter),
    prisma.$queryRaw<Array<{ all: number; debt: number; paid: number }>>`
      SELECT COUNT(*)::int AS "all",
        COUNT(*) FILTER (WHERE ${AMOUNT} - ${APPLIED} > 0)::int AS debt,
        COUNT(*) FILTER (WHERE ${AMOUNT} - ${APPLIED} <= 0)::int AS paid
      ${portalScope(customerId, filter)}
    `,
    prisma.warehouse.findMany({
      where: { invoices: { some: { customerId, cancelled: false } } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
  ]);

  return {
    customer,
    overall,
    period,
    counts: { all: Number(counts?.all || 0), debt: Number(counts?.debt || 0), paid: Number(counts?.paid || 0) },
    warehouses,
  };
}

const PORTAL_LINE_SELECT = {
  id: true,
  createdAt: true,
  totalAmount: true,
  discount: true,
  netAmount: true,
  paidAmount: true,
  returnedAmount: true,
  status: true,
  warehouse: { select: { id: true, name: true } },
  payments: { select: { amount: true, method: true, returnId: true, reversalOfId: true } },
  returns: { select: { totalValue: true } },
} as const;

/** One page of the filtered invoice lines, newest first, with the same amounts as every act. */
export async function getPortalLines(customerId: number, filter: PortalFilter, page: { skip: number; take: number }) {
  const [ids, totals] = await Promise.all([
    prisma.$queryRaw<Array<{ id: number }>>`
      SELECT i.id
      ${portalScope(customerId, filter)}
      ${STATUS_SQL[filter.status]}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT ${page.take} OFFSET ${page.skip}
    `,
    totalsOf(customerId, filter),
  ]);
  const order = ids.map((row) => Number(row.id));
  const invoices = order.length
    ? await prisma.invoice.findMany({ where: { id: { in: order }, customerId }, select: PORTAL_LINE_SELECT })
    : [];
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const rows = order.flatMap((id) => {
    const invoice = byId.get(id);
    if (!invoice) return [];
    const { payments, returns, ...rest } = invoice;
    return [{ ...rest, ...statementInvoiceAmounts({ ...rest, payments }), returnEvents: returns }];
  });
  return { rows, total: totals.count };
}

/** One invoice of this customer with its goods, payments and returns; null for anyone else's. */
export async function getPortalInvoice(customerId: number, invoiceId: number) {
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, customerId, cancelled: false },
    select: {
      ...PORTAL_LINE_SELECT,
      items: {
        orderBy: { id: 'asc' },
        select: {
          id: true,
          productNameSnapshot: true,
          product: { select: { name: true } },
          quantity: true,
          packageQuantity: true,
          extraUnitQuantity: true,
          packageNameSnapshot: true,
          baseUnitNameSnapshot: true,
          unitsPerPackageSnapshot: true,
          sellingPrice: true,
          totalPrice: true,
          returnedQty: true,
        },
      },
      payments: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, amount: true, method: true, returnId: true, reversalOfId: true, createdAt: true },
      },
      returns: { orderBy: { createdAt: 'asc' }, select: { id: true, totalValue: true, createdAt: true } },
    },
  });
  if (!invoice) return null;
  const { payments, returns, items, ...rest } = invoice;
  return {
    ...rest,
    ...statementInvoiceAmounts({ ...rest, payments }),
    items: items.map(({ product, productNameSnapshot, ...item }) => ({
      ...item,
      name: productNameSnapshot || product?.name || `Товар #${item.id}`,
    })),
    paymentEvents: payments,
    returnEvents: returns,
  };
}

/** At most this many customers per request; the client asks in chunks. */
export const STATEMENT_LINES_MAX_CUSTOMERS = 300;

/**
 * Invoice lines of many customers in one query, for the debts page and its act: the same
 * amounts as the history route (statementInvoiceAmounts), without the item details an act
 * does not print. Keyed by customer id; customers with no invoice in scope are absent.
 */
export async function getStatementLines(customerIds: number[], warehouseId?: number | null) {
  const invoices = await prisma.invoice.findMany({
    where: { customerId: { in: customerIds }, cancelled: false, ...(warehouseId ? { warehouseId } : {}) },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      customerId: true,
      createdAt: true,
      totalAmount: true,
      discount: true,
      netAmount: true,
      paidAmount: true,
      returnedAmount: true,
      status: true,
      warehouse: { select: { id: true, name: true } },
      payments: { select: { amount: true, method: true, returnId: true, reversalOfId: true } },
      returns: { select: { totalValue: true } },
    },
  });

  const byCustomer: Record<number, unknown[]> = {};
  for (const { payments, returns, ...invoice } of invoices) {
    (byCustomer[invoice.customerId] ||= []).push({
      ...invoice,
      ...statementInvoiceAmounts({ ...invoice, payments }),
      returnEvents: returns,
    });
  }
  return byCustomer;
}
