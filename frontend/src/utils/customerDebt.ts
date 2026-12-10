import { decimal } from './financial';
export type CustomerPaymentStatus = 'paid' | 'partial' | 'unpaid';

export type DebtCustomer = {
  id: number;
  name: string;
  customerCategory?: string | null;
  phone?: string | null;
  warehouse_names?: string[] | null;
  total_invoiced?: number;
  total_paid?: number;
  balance?: number;
  invoice_count?: number;
  paid_invoice_count?: number;
  partial_invoice_count?: number;
  unpaid_invoice_count?: number;
  paid_invoiced_total?: number;
  paid_collected_total?: number;
  partial_invoiced_total?: number;
  partial_collected_total?: number;
  unpaid_invoiced_total?: number;
  last_purchase_at?: string | null;
};

export type CustomerDebtSummary = {
  totalDebt: number;
  totalPaid: number;
  fullyPaidCount: number;
  partialCount: number;
  unpaidCount: number;
};

const PAYMENT_EPSILON = 0;

export const customerPaymentStatusMeta: Record<CustomerPaymentStatus, { label: string; badgeVariant: 'success' | 'warning' | 'danger' }> = {
  paid: {
    label: 'Оплачено полностью',
    badgeVariant: 'success',
  },
  partial: {
    label: 'Частично оплачено',
    badgeVariant: 'warning',
  },
  unpaid: {
    label: 'Не оплачено',
    badgeVariant: 'danger',
  },
};

export function getCustomerPurchasedTotal(customer: DebtCustomer) {
  return Number(customer.total_invoiced || 0);
}

export function getCustomerPaidTotal(customer: DebtCustomer) {
  return Number(customer.total_paid || 0);
}

export function getCustomerPurchasedTotalByFilter(customer: DebtCustomer, filter: CustomerPaymentStatus | 'all') {
  if (filter === 'paid') {
    return Number(customer.paid_invoiced_total || 0);
  }

  if (filter === 'partial') {
    return Number(customer.partial_invoiced_total || 0);
  }

  if (filter === 'unpaid') {
    return Number(customer.unpaid_invoiced_total || 0);
  }

  return getCustomerPurchasedTotal(customer);
}

export function getCustomerPaidTotalByFilter(customer: DebtCustomer, filter: CustomerPaymentStatus | 'all') {
  if (filter === 'paid') {
    return Number(customer.paid_collected_total || 0);
  }

  if (filter === 'partial') {
    return Number(customer.partial_collected_total || 0);
  }

  if (filter === 'unpaid') {
    return 0;
  }

  return getCustomerPaidTotal(customer);
}

export function getCustomerDebtTotal(customer: DebtCustomer) {
  const debt = Number(customer.balance || 0);
  return debt > PAYMENT_EPSILON ? debt : 0;
}

export function hasCustomerPurchases(customer: DebtCustomer) {
  return getCustomerPurchasedTotal(customer) > PAYMENT_EPSILON || Number(customer.invoice_count || 0) > 0;
}

export function getCustomerPaymentStatus(customer: DebtCustomer): CustomerPaymentStatus {
  const purchased = getCustomerPurchasedTotal(customer);
  const paid = getCustomerPaidTotal(customer);
  const debt = getCustomerDebtTotal(customer);

  if (debt <= PAYMENT_EPSILON) {
    return 'paid';
  }

  if (paid > PAYMENT_EPSILON && debt > PAYMENT_EPSILON) {
    return 'partial';
  }

  if (paid <= PAYMENT_EPSILON && purchased > PAYMENT_EPSILON) {
    return 'unpaid';
  }

  return 'paid';
}

export function getCustomerInvoicesByStatus(customer: DebtCustomer, status: CustomerPaymentStatus) {
  if (status === 'paid') {
    return Number(customer.paid_invoice_count || 0);
  }

  if (status === 'partial') {
    return Number(customer.partial_invoice_count || 0);
  }

  return Number(customer.unpaid_invoice_count || 0);
}

export function customerMatchesPaymentFilter(customer: DebtCustomer, filter: CustomerPaymentStatus | 'all') {
  if (filter === 'all') {
    return hasCustomerPurchases(customer);
  }

  const explicitCount = getCustomerInvoicesByStatus(customer, filter);
  if (explicitCount > 0) {
    return true;
  }

  const hasExplicitCounts =
    Number(customer.paid_invoice_count || 0) > 0 ||
    Number(customer.partial_invoice_count || 0) > 0 ||
    Number(customer.unpaid_invoice_count || 0) > 0;

  if (hasExplicitCounts) {
    return false;
  }

  return getCustomerPaymentStatus(customer) === filter;
}

export function buildCustomerDebtSummary(customers: DebtCustomer[]): CustomerDebtSummary {
  return customers.reduce<CustomerDebtSummary>(
    (summary, customer) => {
      const debt = getCustomerDebtTotal(customer);
      const paid = getCustomerPaidTotal(customer);

      summary.totalDebt = decimal(summary.totalDebt).plus(decimal(debt)).toNumber();
      summary.totalPaid = decimal(summary.totalPaid).plus(decimal(paid)).toNumber();

      if (customerMatchesPaymentFilter(customer, 'paid')) {
        summary.fullyPaidCount += 1;
      }

      if (customerMatchesPaymentFilter(customer, 'partial')) {
        summary.partialCount += 1;
      }

      if (customerMatchesPaymentFilter(customer, 'unpaid')) {
        summary.unpaidCount += 1;
      }

      return summary;
    },
    {
      totalDebt: 0,
      totalPaid: 0,
      fullyPaidCount: 0,
      partialCount: 0,
      unpaidCount: 0,
    },
  );
}

export const customerSortOptions = [
  { value: 'priority', label: 'Приоритет печати' },
  { value: 'debt', label: 'Сначала должники' },
  { value: 'paid', label: 'По сумме оплат' },
  { value: 'purchased', label: 'По сумме покупок' },
  { value: 'lastPurchase', label: 'По последней покупке' },
  { value: 'name', label: 'По имени' },
] as const;

export type CustomerSortMode = (typeof customerSortOptions)[number]['value'];

/** The order of customers on the debts page and in the reconciliation acts. */
export function compareCustomersForSort(a: DebtCustomer, b: DebtCustomer, mode: CustomerSortMode): number {
  if (mode === 'name') {
    return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
  }

  if (mode === 'paid') {
    return decimal(getCustomerPaidTotal(b)).minus(decimal(getCustomerPaidTotal(a))).toNumber();
  }

  if (mode === 'purchased') {
    return decimal(getCustomerPurchasedTotal(b)).minus(decimal(getCustomerPurchasedTotal(a))).toNumber();
  }

  if (mode === 'lastPurchase') {
    return new Date(b.last_purchase_at || 0).getTime() - new Date(a.last_purchase_at || 0).getTime();
  }

  if (mode === 'priority') {
    const debtDiff = decimal(getCustomerDebtTotal(b)).minus(decimal(getCustomerDebtTotal(a))).toNumber();
    if (debtDiff !== 0) {
      return debtDiff;
    }

    const lastPurchaseDiff = new Date(b.last_purchase_at || 0).getTime() - new Date(a.last_purchase_at || 0).getTime();
    if (lastPurchaseDiff !== 0) {
      return lastPurchaseDiff;
    }

    return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
  }

  const debtDiff = decimal(getCustomerDebtTotal(b)).minus(decimal(getCustomerDebtTotal(a))).toNumber();
  if (debtDiff !== 0) {
    return debtDiff;
  }

  return decimal(getCustomerPurchasedTotal(b)).minus(decimal(getCustomerPurchasedTotal(a))).toNumber();
}
