import { addMoney, balancePaidAmount, decimal } from './financial';

/**
 * One definition of a reconciliation-statement line, shared by every statement the app
 * produces (staff print/PDF, the debts page and the customer portal). It follows the
 * server (customer-statement.service / the customer list aggregates):
 *   paid    = payments toward the balance (goods-return adjustments excluded, reversals
 *             included), never above the invoice total
 *   balance = amount − paid
 * so on every row, and in every total, Сумма − Оплачено = Остаток.
 */

export type StatementStatus = 'paid' | 'partial' | 'unpaid';

/** Below this an amount is treated as zero: money is kept in whole cents. */
export const STATEMENT_EPSILON = 0.005;

export type StatementSourceInvoice = {
  id: number;
  createdAt: string;
  netAmount: unknown;
  paidAmount?: unknown;
  balancePaidAmount?: unknown;
  returnedAmount?: unknown;
  warehouse?: { id?: number; name?: string } | null;
  paymentEvents?: Array<{ amount: unknown; returnId?: unknown; reversalOfId?: unknown; method?: unknown }>;
  returnEvents?: Array<{ totalValue?: unknown }>;
  payments?: Array<{ amount: unknown; returnId?: unknown; reversalOfId?: unknown; method?: unknown }>;
};

export type StatementRow = {
  id: number;
  createdAt: string;
  document: string;
  warehouseId: number | null;
  warehouseName: string;
  amount: number;
  paid: number;
  returned: number;
  balance: number;
  status: StatementStatus;
};

export type StatementTotals = { amount: number; paid: number; returned: number; balance: number };

const nonNegative = (value: unknown) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
};

export function buildStatementRow(invoice: StatementSourceInvoice): StatementRow {
  const amount = nonNegative(invoice.netAmount);
  // The server's figure when present; otherwise computed from the payments (null must not
  // read as 0, which would silently drop every payment from the line).
  const storedPaid =
    invoice.balancePaidAmount === undefined || invoice.balancePaidAmount === null || invoice.balancePaidAmount === ''
      ? NaN
      : Number(invoice.balancePaidAmount);
  const paidTowardBalance = Number.isFinite(storedPaid)
    ? storedPaid
    : balancePaidAmount((invoice.paymentEvents || invoice.payments) as any[], invoice.paidAmount);
  const paid = Math.min(nonNegative(paidTowardBalance), amount);
  const balance = Math.max(0, decimal(amount).minus(decimal(paid)).toNumber());

  return {
    id: invoice.id,
    createdAt: invoice.createdAt,
    document: `Накладная №${invoice.id}`,
    warehouseId: invoice.warehouse?.id ?? null,
    warehouseName: invoice.warehouse?.name || '—',
    amount,
    paid,
    // The stored total, or the sum of the return records when that is larger (older
    // invoices may lack the stored figure).
    returned: Math.max(
      nonNegative(invoice.returnedAmount),
      addMoney(...(invoice.returnEvents || []).map((itemReturn) => nonNegative(itemReturn.totalValue))),
    ),
    balance,
    status: balance <= STATEMENT_EPSILON ? 'paid' : paid > STATEMENT_EPSILON ? 'partial' : 'unpaid',
  };
}

export const buildStatementRows = (invoices: StatementSourceInvoice[]) =>
  invoices
    .map(buildStatementRow)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || a.id - b.id);

export const sumStatementRows = (rows: StatementRow[]): StatementTotals => ({
  amount: addMoney(...rows.map((row) => row.amount)),
  paid: addMoney(...rows.map((row) => row.paid)),
  returned: addMoney(...rows.map((row) => row.returned)),
  balance: addMoney(...rows.map((row) => row.balance)),
});

export const statementStatusLabel: Record<StatementStatus, string> = {
  paid: 'Оплачено',
  partial: 'Частично оплачено',
  unpaid: 'Не оплачено',
};

export type StatementStatusFilter = 'all' | 'debt' | StatementStatus;

export type StatementFilter = {
  /** yyyy-mm-dd, inclusive, local time */
  from?: string;
  /** yyyy-mm-dd, inclusive, local time */
  to?: string;
  status?: StatementStatusFilter;
  warehouseId?: number | null;
};

const startOfLocalDay = (dateKey: string) => new Date(`${dateKey}T00:00:00`).getTime();

export function filterStatementRows(rows: StatementRow[], filter: StatementFilter) {
  const from = filter.from ? startOfLocalDay(filter.from) : null;
  const toExclusive = filter.to ? startOfLocalDay(filter.to) + 24 * 60 * 60 * 1000 : null;
  const status = filter.status || 'all';

  return rows.filter((row) => {
    const time = new Date(row.createdAt).getTime();
    if (from !== null && time < from) return false;
    if (toExclusive !== null && time >= toExclusive) return false;
    if (filter.warehouseId && row.warehouseId !== filter.warehouseId) return false;
    if (status === 'debt') return row.balance > STATEMENT_EPSILON;
    if (status !== 'all') return row.status === status;
    return true;
  });
}

export const formatStatementDate = (value: string | Date) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('ru-RU');
};

/** A file-name-safe slug that keeps Cyrillic (phones save the name as given). */
export const toFileNamePart = (value: string) =>
  String(value || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 60) || 'klient';

/** One customer in a reconciliation statement (print or PDF). */
export type StatementCustomer = {
  id: number;
  name: string;
  phone?: string;
  /** Used when no invoice lines are attached (the summary-only statement). */
  purchasedTotal: number;
  paidTotal: number;
  debtTotal: number;
  statusLabel: string;
  invoices: StatementSourceInvoice[];
  /** e.g. "01.11.2026 – 30.11.2026"; shown on the customer's sheet when the lines are a period. */
  periodLabel?: string;
  /** Which invoices the sheet lists, e.g. "только неоплаченные". */
  scopeLabel?: string;
  /** The customer's whole debt today, shown when the lines are only part of the history. */
  currentDebt?: number;
};

/**
 * The lines and totals of one customer's sheet. With invoice lines attached, every total
 * is the sum of those lines, so the header, the table and the total row always agree.
 */
export function getStatementCustomerDetail(customer: StatementCustomer) {
  const rows = buildStatementRows(customer.invoices || []);
  const totals: StatementTotals = rows.length
    ? sumStatementRows(rows)
    : { amount: customer.purchasedTotal, paid: customer.paidTotal, returned: 0, balance: customer.debtTotal };
  return { rows, totals };
}

/** A summary-table entry whose totals are its own invoice lines when it has any. */
export function withLineTotals<T extends StatementCustomer>(customer: T): T {
  if (!customer.invoices?.length) return customer;
  const { totals } = getStatementCustomerDetail(customer);
  return { ...customer, purchasedTotal: totals.amount, paidTotal: totals.paid, debtTotal: totals.balance };
}

/** Invoices that still have money owed on them (unpaid or partly paid). */
export const UNPAID_SCOPE_LABEL = 'только неоплаченные';

export const onlyUnpaidInvoices = <T extends StatementSourceInvoice>(invoices: T[]) =>
  invoices.filter((invoice) => buildStatementRow(invoice).balance > STATEMENT_EPSILON);
