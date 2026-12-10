import { decimal } from '../utils/financial.js';
import { addMoney } from '../utils/financial.js';
import prisma from '../db/prisma.js';
import { roundMoney } from '../utils/money.js';
import { buildCreatedAtRange, getLineCost, getInvoiceLineRevenues } from '../routes/reports.helpers.js';
import { INVOICE_PAYMENT_STATUSES, type InvoicePaymentStatus } from '../routes/invoices.helpers.js';
import { CashService } from './cash.service.js';

const PAYMENT_EPSILON = 0;

type DbClient = Pick<typeof prisma, 'invoice' | 'user' | 'payment'>;

export type StaffStatsPeriod = {
  start?: string;
  end?: string;
  warehouseId?: number | null;
};

export type StaffStatusBucket = {
  count: number;
  amount: number;
  paid: number;
  debt: number;
};

export type StaffMetrics = {
  invoicesCount: number;
  soldAmount: number;
  paidAmount: number;
  debtAmount: number;
  returnedAmount: number;
  averageCheck: number;
  collectionRate: number;
  byStatus: Record<InvoicePaymentStatus, StaffStatusBucket>;
};

export type StaffStatsGroupRow = {
  userId: number;
  status: string | null;
  _count: { _all: number };
  _sum: {
    netAmount: unknown;
    paidAmount: unknown;
    returnedAmount: unknown;
  };
};

const STAFF_USER_SELECT = {
  id: true,
  username: true,
  role: true,
  active: true,
  warehouse: { select: { id: true, name: true } },
} as const;

const emptyBucket = (): StaffStatusBucket => ({ count: 0, amount: 0, paid: 0, debt: 0 });

const resolveBucketStatus = (status: string | null, netAmount: number, paidAmount: number): InvoicePaymentStatus => {
  if (INVOICE_PAYMENT_STATUSES.includes(status as InvoicePaymentStatus)) {
    return status as InvoicePaymentStatus;
  }
  if (paidAmount > 0 && paidAmount >= decimal(netAmount).minus(decimal(PAYMENT_EPSILON)).toNumber()) return 'paid';
  return paidAmount > 0 ? 'partial' : 'unpaid';
};

/**
 * Folds `invoice.groupBy(['userId', 'status'])` rows into one metrics object.
 *
 * Per-invoice paidAmount never exceeds netAmount for partial/unpaid invoices, so
 * their summed difference is the exact debt. For fully paid invoices the applied
 * payment is the invoice amount itself — any historical overpayment ("сдача")
 * must not inflate the "Оплачено" figure above what was actually sold.
 */
export const buildStaffMetrics = (rows: StaffStatsGroupRow[]): StaffMetrics => {
  const byStatus: Record<InvoicePaymentStatus, StaffStatusBucket> = {
    paid: emptyBucket(),
    partial: emptyBucket(),
    unpaid: emptyBucket(),
  };
  let returnedAmount = 0;

  for (const row of rows) {
    const netAmount = Number(row._sum.netAmount || 0);
    const rawPaid = Math.max(0, Number(row._sum.paidAmount || 0));
    const status = resolveBucketStatus(row.status, netAmount, rawPaid);
    const bucket = byStatus[status];
    const appliedPaid = Math.min(rawPaid, netAmount);

    bucket.count += Number(row._count._all || 0);
    bucket.amount = addMoney(bucket.amount, netAmount);
    bucket.paid = addMoney(bucket.paid, appliedPaid);
    bucket.debt = addMoney(bucket.debt, Math.max(0, addMoney(netAmount, -appliedPaid)));
    returnedAmount = addMoney(returnedAmount, row._sum.returnedAmount || 0);
  }

  for (const bucket of Object.values(byStatus)) {
    bucket.amount = roundMoney(bucket.amount);
    bucket.paid = roundMoney(bucket.paid);
    bucket.debt = roundMoney(bucket.debt);
  }

  const invoicesCount = byStatus.paid.count + byStatus.partial.count + byStatus.unpaid.count;
  const soldAmount = roundMoney(decimal(byStatus.paid.amount).plus(decimal(byStatus.partial.amount)).plus(decimal(byStatus.unpaid.amount)).toNumber());
  const paidAmount = roundMoney(decimal(byStatus.paid.paid).plus(decimal(byStatus.partial.paid)).plus(decimal(byStatus.unpaid.paid)).toNumber());
  const debtAmount = roundMoney(decimal(byStatus.paid.debt).plus(decimal(byStatus.partial.debt)).plus(decimal(byStatus.unpaid.debt)).toNumber());

  return {
    invoicesCount,
    soldAmount,
    paidAmount,
    debtAmount,
    returnedAmount: roundMoney(returnedAmount),
    averageCheck: invoicesCount > 0 ? roundMoney(decimal(soldAmount).div(decimal(invoicesCount)).toNumber()) : 0,
    collectionRate: soldAmount > PAYMENT_EPSILON ? Math.min(1, decimal(paidAmount).div(decimal(soldAmount)).toNumber()) : 0,
    byStatus,
  };
};

const buildStatsWhere = (period: StaffStatsPeriod, userId?: number) => {
  const where: Record<string, unknown> = { cancelled: false };

  if (period.start || period.end) {
    where.createdAt = buildCreatedAtRange({ start: period.start, end: period.end });
  }
  if (period.warehouseId) {
    where.warehouseId = period.warehouseId;
  }
  if (userId) {
    where.userId = userId;
  }

  return where;
};

const groupInvoicesByStatus = async (client: DbClient, where: Record<string, unknown>, byUser: boolean) => {
  const rows = await ((client.invoice.groupBy as any)({
    by: byUser ? ['userId', 'status'] : ['status'],
    where,
    _count: { _all: true },
    _sum: { netAmount: true, paidAmount: true, returnedAmount: true },
  }) as Promise<StaffStatsGroupRow[]>);

  // Old goods returns also lowered paid_amount through an offset entry, although that
  // money was received. Same rule as getTotalOutstandingDebt and the customer totals.
  const offsets = await client.payment.findMany({
    where: {
      amount: { lt: 0 },
      reversalOfId: null,
      OR: [{ returnId: { not: null } }, { method: { equals: 'refund', mode: 'insensitive' } }],
      invoice: where,
    },
    select: { amount: true, invoice: { select: { userId: true, status: true } } },
  });
  for (const offset of offsets) {
    const row = rows.find((candidate) => candidate.status === offset.invoice?.status && (!byUser || candidate.userId === offset.invoice?.userId));
    if (row) row._sum.paidAmount = addMoney(row._sum.paidAmount, -Number(offset.amount));
  }

  return rows;
};

const isCustomerRole = (role: unknown) => String(role || '').toUpperCase() === 'CUSTOMER';

// ---- Money a staff member received (by the day of the payment) ----
// The same receipts the cash control counts: a payment taken from a client, not a reversal
// entry. One cancelled later is listed but not counted.

const buildReceiptsWhere = (period: StaffStatsPeriod, userId?: number) => ({
  amount: { gt: 0 },
  reversalOfId: null,
  ...(userId ? { userId } : {}),
  ...(period.start || period.end ? { createdAt: buildCreatedAtRange({ start: period.start, end: period.end }) } : {}),
  ...(period.warehouseId ? { invoice: { warehouseId: period.warehouseId } } : {}),
});

/** Received and not cancelled since, per staff member. */
const receivedByUser = async (client: DbClient, period: StaffStatsPeriod) => {
  const rows = await (client.payment.groupBy as any)({
    by: ['userId'],
    where: { ...buildReceiptsWhere(period), reversal: { is: null } },
    _sum: { amount: true },
    _count: { _all: true },
  });
  return new Map<number, { amount: number; count: number }>(
    (rows as any[]).map((row) => [Number(row.userId), { amount: addMoney(row._sum?.amount ?? 0), count: Number(row._count?._all || 0) }]),
  );
};

export type StaffReceiptDestination = 'main_cash' | 'on_hand' | 'pending' | 'confirmed' | 'cancelled';

export class StaffStatsService {
  /** All staff with their sales metrics for the period, best sellers first. */
  static async getStaffStatsList(period: StaffStatsPeriod, client: DbClient = prisma) {
    const rows = await groupInvoicesByStatus(client, buildStatsWhere(period), true);

    const rowsByUser = new Map<number, StaffStatsGroupRow[]>();
    for (const row of rows) {
      const list = rowsByUser.get(row.userId) || [];
      list.push(row);
      rowsByUser.set(row.userId, list);
    }

    // Every active staff account is listed (even with zero sales, so the admin
    // sees who sold nothing), plus deactivated accounts that still have invoices
    // in the period so their history never silently disappears from the totals.
    const receivers = await receivedByUser(client, period);
    const users = await client.user.findMany({
      where: {
        OR: [{ active: true }, { id: { in: [...new Set([...rowsByUser.keys(), ...receivers.keys()])] } }],
      },
      select: STAFF_USER_SELECT,
    });

    // Money each one took from clients in the period, whichever invoice it was for.
    const received = receivers;

    const staff = users
      .filter((user) => rowsByUser.has(user.id) || received.has(user.id) || !isCustomerRole(user.role))
      .map((user) => ({
        ...user,
        ...buildStaffMetrics(rowsByUser.get(user.id) || []),
        receivedAmount: received.get(user.id)?.amount ?? 0,
        receivedCount: received.get(user.id)?.count ?? 0,
      }))
      .sort((a, b) => decimal(b.soldAmount).minus(decimal(a.soldAmount)).toNumber() || a.username.localeCompare(b.username, 'ru'));

    return {
      totals: {
        ...buildStaffMetrics(rows),
        receivedAmount: addMoney(...[...received.values()].map((entry) => entry.amount)),
        receivedCount: [...received.values()].reduce((sum, entry) => sum + entry.count, 0),
      },
      staff,
    };
  }

  /** Metrics for one staff member; `null` when the user does not exist. */
  static async getStaffSummary(
    userId: number,
    period: StaffStatsPeriod,
    options: { includeProfit: boolean },
    client: DbClient = prisma,
  ) {
    const user = await client.user.findUnique({ where: { id: userId }, select: STAFF_USER_SELECT });
    if (!user) {
      return null;
    }

    const where = buildStatsWhere(period, userId);
    const rows = await groupInvoicesByStatus(client, where, false);
    const metrics = buildStaffMetrics(rows.map((row) => ({ ...row, userId })));

    let profit: number | undefined;
    if (options.includeProfit) {
      // Same revenue/cost methodology as the Reports "Прибыль" endpoint and the
      // invoice list, so a staff member's profit never disagrees across screens.
      const invoices = await client.invoice.findMany({
        where,
        select: {
          netAmount: true,
          discount: true,
          items: {
            select: {
              quantity: true,
              returnedQty: true,
              id: true,
              totalPrice: true,
              discount: true,
              eligibleNetAmount: true,
              allocatedOrderDiscount: true,
              sellingPrice: true,
              costPrice: true,
              saleAllocations: { select: { quantity: true, batch: { select: { costPrice: true } } } },
            },
          },
        },
      });

      profit = roundMoney(
        invoices.reduce(
          (sum, invoice) => {
            const revenues = getInvoiceLineRevenues(invoice);
            return addMoney(sum, invoice.items.reduce((lineSum, item, index) => addMoney(lineSum, revenues[index], -getLineCost(item)), 0));
          },
          0,
        ),
      );
    }

    return {
      user,
      period: { start: period.start ?? null, end: period.end ?? null },
      ...metrics,
      ...(profit !== undefined ? { profit } : {}),
    };
  }

  /**
   * Money the staff member took from clients in the period (by payment day), whatever
   * invoice it was for, and where it is now: an administrator's is in the main cash at
   * once; a staff member's is on hand until handed over and confirmed. `null` when the
   * user does not exist.
   */
  static async getStaffReceipts(userId: number, period: StaffStatsPeriod, client: typeof prisma = prisma) {
    const user = await client.user.findUnique({ where: { id: userId }, select: STAFF_USER_SELECT });
    if (!user) return null;
    const isAdmin = String(user.role || '').toUpperCase() === 'ADMIN';
    const where = buildReceiptsWhere(period, userId);

    const notCancelled = { reversal: { is: null } };
    // Where "Принято" differs from "Оплачено" (which counts the payments on the invoices
    // this person sold, whoever took them): money taken on colleagues' invoices, and money
    // colleagues took on this person's invoices. Same period rule: the day of the payment.
    const receiptsOfAnyone = buildReceiptsWhere(period);
    const [onOwn, onOthers, othersOnOwn] = await Promise.all([
      client.payment.aggregate({ where: { ...where, ...notCancelled, invoice: { ...(where as any).invoice, userId } }, _sum: { amount: true } }),
      client.payment.aggregate({ where: { ...where, ...notCancelled, invoice: { ...(where as any).invoice, userId: { not: userId } } }, _sum: { amount: true } }),
      client.payment.aggregate({
        where: { ...receiptsOfAnyone, ...notCancelled, userId: { not: userId }, invoice: { ...(receiptsOfAnyone as any).invoice, userId } },
        _sum: { amount: true },
      }),
    ]);

    const [counted, cancelled, byMethod, payments] = await Promise.all([
      client.payment.aggregate({ where: { ...where, reversal: { is: null } }, _sum: { amount: true }, _count: { _all: true } }),
      client.payment.aggregate({ where: { ...where, reversal: { isNot: null } }, _sum: { amount: true }, _count: { _all: true } }),
      (client.payment.groupBy as any)({ by: ['method'], where: { ...where, reversal: { is: null } }, _sum: { amount: true }, _count: { _all: true } }),
      client.payment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 200,
        select: {
          id: true,
          amount: true,
          method: true,
          createdAt: true,
          invoiceId: true,
          customer: { select: { name: true } },
          invoice: { select: { user: { select: { id: true, username: true } } } },
          reversal: { select: { createdAt: true } },
          cashHandoverItems: { where: { active: true }, select: { handoverId: true, handover: { select: { status: true } } } },
        },
      }),
    ]);

    const destinationOf = (payment: (typeof payments)[number]): StaffReceiptDestination => {
      const handover = payment.cashHandoverItems[0];
      if (handover?.handover.status === 'confirmed') return 'confirmed';
      if (handover?.handover.status === 'pending') return 'pending';
      if (payment.reversal) return 'cancelled';
      return isAdmin || payment.method !== 'cash' ? 'main_cash' : 'on_hand';
    };

    return {
      user,
      period: { start: period.start ?? null, end: period.end ?? null },
      receivedAmount: addMoney(counted._sum.amount ?? 0),
      receivedCount: counted._count._all,
      cancelledAmount: addMoney(cancelled._sum.amount ?? 0),
      cancelledCount: cancelled._count._all,
      breakdown: {
        /** Taken on invoices this person sold. */
        onOwnInvoices: addMoney(onOwn._sum.amount ?? 0),
        /** Taken on invoices colleagues sold. */
        onOthersInvoices: addMoney(onOthers._sum.amount ?? 0),
        /** Taken by colleagues on invoices this person sold (in «Оплачено», not in «Принято»). */
        takenByOthersOnOwnInvoices: addMoney(othersOnOwn._sum.amount ?? 0),
      },
      byMethod: (byMethod as any[])
        .map((row) => ({ method: String(row.method), amount: addMoney(row._sum?.amount ?? 0), count: Number(row._count?._all || 0) }))
        .sort((a, b) => b.amount - a.amount),
      // A staff member's cash right now (all time), as in «Моя касса» and the cash control.
      cash: isAdmin ? null : (await CashService.myCash(userId)).summary,
      payments: payments.map((payment) => ({
        paymentId: payment.id,
        at: payment.createdAt,
        amount: payment.amount,
        method: payment.method,
        invoiceId: payment.invoiceId,
        customer: payment.customer?.name ?? null,
        cancelled: Boolean(payment.reversal),
        handoverId: payment.cashHandoverItems[0]?.handoverId ?? null,
        destination: destinationOf(payment),
        /** Who sold the invoice, when it was a colleague. */
        soldBy: payment.invoice?.user && payment.invoice.user.id !== userId ? payment.invoice.user.username : null,
      })),
      hasMore: counted._count._all + cancelled._count._all > payments.length,
    };
  }
}
