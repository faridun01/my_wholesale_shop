import type { MoneyValue } from '../utils/financial';
import client from './client';

export type StaffInvoiceStatus = 'paid' | 'partial' | 'unpaid';

export type StaffStatusBucket = {
  count: number;
  amount: MoneyValue;
  paid: MoneyValue;
  debt: MoneyValue;
};

export type StaffMetrics = {
  invoicesCount: number;
  soldAmount: MoneyValue;
  paidAmount: MoneyValue;
  debtAmount: MoneyValue;
  returnedAmount: MoneyValue;
  averageCheck: MoneyValue;
  /** 0..1 — share of sold amount already paid. */
  collectionRate: number;
  byStatus: Record<StaffInvoiceStatus, StaffStatusBucket>;
};

export type StaffUser = {
  id: number;
  username: string;
  role: string;
  active: boolean;
  warehouse: { id: number; name: string } | null;
};

/** Money taken from clients in the period (by payment day), whatever invoice it was for. */
export type StaffReceivedTotals = { receivedAmount: MoneyValue; receivedCount: number };

export type StaffStatsRow = StaffUser & StaffMetrics & StaffReceivedTotals;

export type StaffStatsResponse = {
  totals: StaffMetrics & StaffReceivedTotals;
  staff: StaffStatsRow[];
};

export type StaffSummary = StaffMetrics & {
  user: StaffUser;
  period: { start: string | null; end: string | null };
  /** Admin only. */
  profit?: MoneyValue;
};

export type StaffPeriodParams = {
  start?: string;
  end?: string;
  warehouseId?: number | null;
};

const toPeriodQuery = (params: StaffPeriodParams) => ({
  start: params.start || undefined,
  end: params.end || undefined,
  warehouseId: params.warehouseId || undefined,
});

export const getStaffStats = async (params: StaffPeriodParams) => {
  const response = await client.get<StaffStatsResponse>('/staff/stats', { params: toPeriodQuery(params) });
  return response.data;
};

export const getStaffSummary = async (userId: number, params: StaffPeriodParams) => {
  const response = await client.get<StaffSummary>(`/staff/${userId}/summary`, { params: toPeriodQuery(params) });
  return response.data;
};

export const getStaffInvoices = async (params: StaffPeriodParams & {
  userId: number;
  status?: StaffInvoiceStatus;
  page: number;
  limit: number;
}) => {
  const response = await client.get<any[]>('/invoices', {
    params: {
      ...toPeriodQuery(params),
      userId: params.userId,
      status: params.status || undefined,
      page: params.page,
      limit: params.limit,
    },
  });

  const items = Array.isArray(response.data) ? response.data : [];
  const hasMoreHeader = response.headers?.['x-has-more'];
  // The header is only readable when the API is same-origin (or exposes it);
  // otherwise a full page means there may be more to load.
  const hasMore = hasMoreHeader !== undefined ? String(hasMoreHeader) === 'true' : items.length === params.limit;

  return { items, hasMore };
};

/** Where a received payment is now. */
export type StaffReceiptDestination = 'main_cash' | 'on_hand' | 'pending' | 'confirmed' | 'cancelled';

export type StaffReceipts = StaffReceivedTotals & {
  user: StaffUser;
  cancelledAmount: MoneyValue;
  cancelledCount: number;
  /** Why «Принято» differs from «Оплачено» (payments on the invoices this person sold). */
  breakdown: { onOwnInvoices: MoneyValue; onOthersInvoices: MoneyValue; takenByOthersOnOwnInvoices: MoneyValue };
  byMethod: Array<{ method: string; amount: MoneyValue; count: number }>;
  /** A staff member's cash right now; null for an administrator (in the main cash at once). */
  cash: { onHand: MoneyValue; pendingAmount: MoneyValue; pendingCount: number; confirmed: MoneyValue } | null;
  payments: Array<{
    paymentId: number;
    at: string;
    amount: MoneyValue;
    method: string;
    invoiceId: number | null;
    customer: string | null;
    cancelled: boolean;
    handoverId: number | null;
    destination: StaffReceiptDestination;
    /** The colleague who sold the invoice; null for one's own sale. */
    soldBy: string | null;
  }>;
  /** More payments in the period than listed (the newest 200 are listed; totals cover all). */
  hasMore: boolean;
};

export const getStaffReceipts = async (userId: number, params: StaffPeriodParams) => {
  const response = await client.get<StaffReceipts>(`/staff/${userId}/receipts`, { params: toPeriodQuery(params) });
  return response.data;
};
