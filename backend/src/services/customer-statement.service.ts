import prisma from '../db/prisma.js';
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

/**
 * A customer's own statement for the customer portal. Selects only what the customer may
 * see: no cost prices, no staff accounts, no internal snapshots.
 */
export async function getCustomerPortalStatement(customerId: number) {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, name: true, phone: true, companyName: true },
  });
  if (!customer) return null;

  const invoices = await prisma.invoice.findMany({
    where: { customerId, cancelled: false },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      createdAt: true,
      totalAmount: true,
      discount: true,
      netAmount: true,
      paidAmount: true,
      returnedAmount: true,
      status: true,
      warehouse: { select: { id: true, name: true } },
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
      returns: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, totalValue: true, createdAt: true },
      },
    },
  });

  return {
    customer,
    invoices: invoices.map(({ payments, returns, items, ...invoice }) => ({
      ...invoice,
      ...statementInvoiceAmounts({ ...invoice, payments }),
      items: items.map(({ product, productNameSnapshot, ...item }) => ({
        ...item,
        name: productNameSnapshot || product?.name || `Товар #${item.id}`,
      })),
      paymentEvents: payments,
      returnEvents: returns,
    })),
  };
}
