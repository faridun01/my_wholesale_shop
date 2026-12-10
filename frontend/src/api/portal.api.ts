import client from './client';
import type { StatementSourceInvoice } from '../utils/customerStatement';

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

export type PortalStatementInvoice = Omit<StatementSourceInvoice, 'paymentEvents' | 'payments' | 'returnEvents'> & {
  invoiceBalance: string | number;
  items: PortalStatementItem[];
  paymentEvents: Array<{ id: number; amount: string | number; method: string; createdAt: string; returnId?: number | null; reversalOfId?: number | null }>;
  returnEvents: Array<{ id: number; totalValue: string | number; createdAt: string }>;
};

export type PortalStatement = {
  customer: { id: number; name: string; phone?: string | null; companyName?: string | null };
  invoices: PortalStatementInvoice[];
};

/** The signed-in customer's own statement; the server scopes it to the linked customer. */
export const getMyStatement = async () => (await client.get<PortalStatement>('/portal/statement')).data;
