import client from './client';
import { fetchAllPages } from './fetchAllPages';
import { getCachedReference, invalidateReferenceCachePrefix } from './referenceCache';

const CUSTOMERS_CACHE_KEY = 'customers';

export const getCustomers = async (options?: { force?: boolean; warehouseId?: number | string | null }) => {
  const warehouseId = options?.warehouseId ? String(options.warehouseId) : undefined;
  const cacheKey = warehouseId ? `${CUSTOMERS_CACHE_KEY}_wh_${warehouseId}` : CUSTOMERS_CACHE_KEY;

  return getCachedReference(
    cacheKey,
    () => fetchAllPages('/customers', { warehouseId: warehouseId || undefined }),
    options,
  );
};

export const createCustomer = async (data: any) => {
  const response = await client.post('/customers', data);
  invalidateReferenceCachePrefix(CUSTOMERS_CACHE_KEY);
  return response.data;
};

export const updateCustomer = async (id: number, data: any) => {
  const response = await client.put(`/customers/${id}`, data);
  invalidateReferenceCachePrefix(CUSTOMERS_CACHE_KEY);
  return response.data;
};

export const deleteCustomer = async (id: number) => {
  const response = await client.delete(`/customers/${id}`);
  invalidateReferenceCachePrefix(CUSTOMERS_CACHE_KEY);
  return response.data;
};

// Every page: a statement built from the first page alone silently drops older invoices.
// warehouseId narrows an administrator's statement to the warehouse on screen.
export const getCustomerHistory = async (id: number, options?: { warehouseId?: number | string | null }) =>
  fetchAllPages(`/customers/${id}/history`, {
    warehouseId: options?.warehouseId ? String(options.warehouseId) : undefined,
  });

const STATEMENT_LINES_CHUNK = 200;

/**
 * Invoice lines of many customers (administrators only), keyed by customer id: one request
 * per 200 customers instead of one per customer, so a long debtors list stays far below the
 * API rate limit. Throws if any part fails: an act must not be built from part of the data.
 */
export const getCustomersStatementLines = async (
  customerIds: number[],
  options?: { warehouseId?: number | string | null },
): Promise<Record<number, any[]>> => {
  const ids = [...new Set(customerIds)];
  const result: Record<number, any[]> = {};
  for (let start = 0; start < ids.length; start += STATEMENT_LINES_CHUNK) {
    const chunk = ids.slice(start, start + STATEMENT_LINES_CHUNK);
    const response = await client.get('/customers/statement-lines', {
      params: { ids: chunk.join(','), warehouseId: options?.warehouseId ? String(options.warehouseId) : undefined },
    });
    Object.assign(result, response.data || {});
  }
  // A customer with no invoice in scope has none, not "unknown".
  ids.forEach((id) => {
    result[id] ||= [];
  });
  return result;
};
