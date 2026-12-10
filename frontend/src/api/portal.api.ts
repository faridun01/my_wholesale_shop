import client from './client';
import type { StatementSourceInvoice } from '../utils/customerStatement';

/**
 * The customer portal's statement. The server filters, totals and pages it, so the page
 * stays fast however long the customer's history becomes.
 */

export type PortalStatusFilter = 'all' | 'debt' | 'paid';

export type PortalFilter = {
  /** YYYY-MM-DD, inclusive */
  from?: string;
  to?: string;
  status: PortalStatusFilter;
  warehouseId?: number | null;
};

export type PortalTotals = { count: number; amount: number; paid: number; returned: number; balance: number };

export type PortalSummary = {
  customer: { id: number; name: string; phone?: string | null; companyName?: string | null };
  /** All invoices: the debt today. */
  overall: PortalTotals;
  /** The current filter. */
  period: PortalTotals;
  /** Invoices per status chip within the period and warehouse. */
  counts: { all: number; debt: number; paid: number };
  warehouses: Array<{ id: number; name: string }>;
  /** The most lines one PDF is built from. */
  exportMaxLines: number;
};

export type PortalLine = Omit<StatementSourceInvoice, 'paymentEvents' | 'payments' | 'returnEvents'> & {
  invoiceBalance: string | number;
  status: string;
  returnEvents?: Array<{ totalValue: string | number }>;
};

export type PortalStatementItem = {
  id: number;
  name: string;
  quantity: number;
  packageQuantity?: number | null;
  extraUnitQuantity?: number | null;
  packageNameSnapshot?: string | null;
  baseUnitNameSnapshot?: string | null;
  unitsPerPackageSnapshot?: number | null;
  sellingPrice: string | number;
  totalPrice: string | number;
  returnedQty?: number;
};

export type PortalInvoiceDetails = Omit<PortalLine, 'returnEvents'> & {
  items: PortalStatementItem[];
  paymentEvents: Array<{ id: number; amount: string | number; method: string; createdAt: string; returnId?: number | null; reversalOfId?: number | null }>;
  returnEvents: Array<{ id: number; totalValue: string | number; createdAt: string }>;
};

const filterParams = (filter: PortalFilter) => ({
  status: filter.status,
  ...(filter.from ? { from: filter.from } : {}),
  ...(filter.to ? { to: filter.to } : {}),
  ...(filter.warehouseId ? { warehouseId: filter.warehouseId } : {}),
});

export const getPortalSummary = async (filter: PortalFilter) =>
  (await client.get<PortalSummary>('/portal/statement/summary', { params: filterParams(filter) })).data;

export const getPortalLinesPage = async (filter: PortalFilter, page: number, limit = 50) => {
  const response = await client.get<PortalLine[]>('/portal/statement/lines', { params: { ...filterParams(filter), page, limit } });
  return {
    rows: Array.isArray(response.data) ? response.data : [],
    hasMore: String(response.headers['x-has-more']) === 'true',
    total: Number(response.headers['x-total-count'] || 0),
  };
};

/** Every line of the filter, for the PDF: a few large pages, keyed by id so none repeats. */
export const getAllPortalLines = async (filter: PortalFilter) => {
  const byId = new Map<number, PortalLine>();
  for (let page = 1; ; page += 1) {
    const { rows, hasMore } = await getPortalLinesPage(filter, page, 1000);
    rows.forEach((row) => byId.set(row.id, row));
    if (!hasMore || rows.length === 0) break;
  }
  return Array.from(byId.values());
};

export const getPortalInvoice = async (id: number) =>
  (await client.get<PortalInvoiceDetails>(`/portal/invoices/${id}`)).data;
