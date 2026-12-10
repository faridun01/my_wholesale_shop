import { useEffect, useRef } from 'react';
import { subscribeCashEvents } from './cashEvents';
import { invalidateReferenceCachePrefix } from './referenceCache';

/**
 * Keeps every screen that shows what customers owe (Клиенты, Долги, the customer's own
 * statement) in step with the database after a payment, a reversal, a sale, an edit or a
 * return — made here, in another tab, or by a colleague on another device.
 */

const CHANGED_EVENT = 'customer-finances-changed';
// Paths whose successful writes change what a customer bought, paid or owes.
const FINANCE_PATH = /^\/?(payments|invoices|customer-orders|customers)(\/|\?|$)/;
const WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete']);

/** Called after a write is confirmed by the server: drops cached customer lists, tells open screens. */
export function notifyCustomerFinancesChanged() {
  invalidateReferenceCachePrefix('customers');
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED_EVENT));
}

export function isCustomerFinanceWrite(method: string | undefined, url: string | undefined) {
  return WRITE_METHODS.has(String(method || '').toLowerCase()) && FINANCE_PATH.test(String(url || ''));
}

/**
 * Re-runs `refresh` when customer finances may have changed: a write in this tab, the tab
 * coming back into view, or (with `liveCashEvents`, staff only) a payment accepted or
 * reversed anywhere. Bursts are merged into one refresh.
 */
export function useCustomerFinanceRefresh(refresh: () => void, options?: { enabled?: boolean; liveCashEvents?: boolean }) {
  const enabled = options?.enabled ?? true;
  const liveCashEvents = options?.liveCashEvents ?? false;
  const latest = useRef(refresh);
  latest.current = refresh;

  useEffect(() => {
    if (!enabled) return undefined;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => latest.current(), 250);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') schedule();
    };

    window.addEventListener(CHANGED_EVENT, schedule);
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', onVisibility);
    const unsubscribeCash = liveCashEvents
      ? subscribeCashEvents((event) => {
          if (event.type === 'payment_accepted' || event.type === 'payment_reversed' || event.type === 'invoice_changed' || event.type === 'resync') {
            invalidateReferenceCachePrefix('customers');
            schedule();
          }
        })
      : undefined;

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(CHANGED_EVENT, schedule);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeCash?.();
    };
  }, [enabled, liveCashEvents]);
}
