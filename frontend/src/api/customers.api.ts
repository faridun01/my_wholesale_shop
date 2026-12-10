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
