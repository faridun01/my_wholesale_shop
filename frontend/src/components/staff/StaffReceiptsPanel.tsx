import { useCallback, useEffect, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { AlertCircle, Banknote, ChevronDown } from 'lucide-react';
import { getStaffReceipts, type StaffReceiptDestination, type StaffReceipts } from '../../api/staff.api';
import { useCustomerFinanceRefresh } from '../../api/customerFinanceEvents';
import { toCents } from '../../utils/financial';
import { formatCount, formatMoney } from '../../utils/format';
import { Skeleton } from '../UI';
import { describeStaffPeriod, type StaffPeriod } from './staffPeriod';

const METHOD_LABELS: Record<string, string> = { cash: 'Наличные', card: 'Карта', transfer: 'Перевод' };
const methodLabel = (method: string) => METHOD_LABELS[method] || method;

const DESTINATION_META: Record<StaffReceiptDestination, { label: string; className: string }> = {
  main_cash: { label: 'в кассе сразу', className: 'bg-emerald-50 text-emerald-700' },
  on_hand: { label: 'на руках', className: 'bg-amber-50 text-amber-700' },
  pending: { label: 'передал, ждёт', className: 'bg-sky-50 text-sky-700' },
  confirmed: { label: 'сдал в кассу', className: 'bg-emerald-50 text-emerald-700' },
  cancelled: { label: 'отменена', className: 'bg-slate-100 text-slate-500' },
};

const formatDateTime = (value: string) =>
  new Date(value).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

type StaffReceiptsPanelProps = {
  userId: number;
  period: StaffPeriod;
  /** Bumped by the parent after a payment made from the card. */
  refreshKey?: number;
};

/**
 * Money the staff member took from clients in the period — by the day of the payment and
 * whatever invoice it was for — the same receipts the cash control counts, and where each
 * one is now.
 */
export default function StaffReceiptsPanel({ userId, period, refreshKey = 0 }: StaffReceiptsPanelProps) {
  const [data, setData] = useState<StaffReceipts | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [isOpen, setIsOpen] = useState(true);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setIsLoading(true);
    setHasError(false);
    try {
      const result = await getStaffReceipts(userId, { start: period.start, end: period.end });
      if (request === requestRef.current) setData(result);
    } catch {
      if (request === requestRef.current) setHasError(true);
    } finally {
      if (request === requestRef.current) setIsLoading(false);
    }
  }, [userId, period.start, period.end]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // A payment taken anywhere (or a handover confirmed) shows up here at once.
  useCustomerFinanceRefresh(() => void load(), { liveCashEvents: true });

  const periodText = describeStaffPeriod(period);

  return (
    <section className="rounded-2xl border border-slate-200/80 bg-white shadow-2xs" aria-label="Принято денег">
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
            <Banknote size={17} aria-hidden="true" />
          </span>
          <span className="min-w-0">
            <span className="block text-sm font-bold text-slate-900">Принято денег</span>
            <span className="block truncate text-[11px] text-slate-500">от клиентов {periodText}, по любым накладным</span>
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {data && !isLoading && (
            <span className="font-mono text-base font-black tabular-nums text-emerald-700">{formatMoney(data.receivedAmount)}</span>
          )}
          <ChevronDown size={16} className={clsx('text-slate-400 transition-transform', isOpen && 'rotate-180')} aria-hidden="true" />
        </span>
      </button>

      {isOpen && (
        <div className="space-y-3 border-t border-slate-100 px-3.5 pb-3.5 pt-3">
          {hasError ? (
            <p role="alert" className="flex items-center justify-between gap-2 rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <span className="flex items-center gap-1.5"><AlertCircle size={14} /> Не удалось загрузить</span>
              <button type="button" onClick={() => void load()} className="font-semibold underline">Повторить</button>
            </p>
          ) : !data ? (
            <div className="space-y-2">
              <Skeleton className="h-12 rounded-xl" />
              <Skeleton className="h-24 rounded-xl" />
            </div>
          ) : (
            <div className={clsx('space-y-3 transition-opacity', isLoading && 'opacity-60')} aria-busy={isLoading}>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div className="rounded-xl bg-emerald-50/70 px-3 py-2">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-emerald-800">Принято</p>
                  <p className="truncate font-mono text-sm font-black tabular-nums text-emerald-800">{formatMoney(data.receivedAmount)}</p>
                  <p className="text-[10px] text-slate-500">{formatCount(data.receivedCount)} оплат</p>
                </div>
                {data.byMethod.map((row) => (
                  <div key={row.method} className="rounded-xl bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{methodLabel(row.method)}</p>
                    <p className="truncate font-mono text-sm font-bold tabular-nums text-slate-900">{formatMoney(row.amount)}</p>
                    <p className="text-[10px] text-slate-500">{formatCount(row.count)} оплат</p>
                  </div>
                ))}
                {toCents(data.cancelledAmount) > 0 && (
                  <div className="rounded-xl bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Отменено</p>
                    <p className="truncate font-mono text-sm font-bold tabular-nums text-slate-400 line-through">{formatMoney(data.cancelledAmount)}</p>
                    <p className="text-[10px] text-slate-500">в сумму не входит</p>
                  </div>
                )}
              </div>

              {/* «Оплачено» above counts payments on the invoices this person sold, whoever took
                  the money; «Принято» is the money this person took, on anyone's invoice. */}
              {(toCents(data.breakdown.onOthersInvoices) > 0 || toCents(data.breakdown.takenByOthersOnOwnInvoices) > 0) && (
                <div className="rounded-xl border border-slate-100 bg-slate-50/70 px-3 py-2 text-[11px] leading-relaxed text-slate-600">
                  <p className="font-semibold text-slate-700">Почему «Принято» не равно «Оплачено»</p>
                  <p>
                    Принял по своим накладным <strong className="font-mono">{formatMoney(data.breakdown.onOwnInvoices)}</strong>
                    {toCents(data.breakdown.onOthersInvoices) > 0 && (
                      <>, по накладным других сотрудников <strong className="font-mono">{formatMoney(data.breakdown.onOthersInvoices)}</strong></>
                    )}
                    .
                  </p>
                  {toCents(data.breakdown.takenByOthersOnOwnInvoices) > 0 && (
                    <p>
                      Его накладные оплачивались и через других сотрудников: <strong className="font-mono">{formatMoney(data.breakdown.takenByOthersOnOwnInvoices)}</strong> —
                      это есть в «Оплачено», но принимал не он.
                    </p>
                  )}
                  <p className="text-slate-500">«Оплачено» считается по накладным, созданным в периоде; «Принято» — по дню оплаты.</p>
                </div>
              )}

              {data.cash ? (
                <p className="rounded-xl bg-amber-50/70 px-3 py-2 text-[11px] text-slate-700">
                  Касса сотрудника сейчас: на руках <strong className="font-mono">{formatMoney(data.cash.onHand)}</strong>
                  {toCents(data.cash.pendingAmount) > 0 && (
                    <> · передал, ждёт подтверждения <strong className="font-mono">{formatMoney(data.cash.pendingAmount)}</strong></>
                  )}
                </p>
              ) : (
                <p className="rounded-xl bg-emerald-50/50 px-3 py-2 text-[11px] text-slate-700">
                  Администратор: принятые деньги сразу в основной кассе («Контроль кассы» → «Приём денег»).
                </p>
              )}

              {data.payments.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-200 px-3 py-5 text-center text-xs text-slate-500">
                  Оплат от клиентов не принимал ({periodText})
                </p>
              ) : (
                <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-100">
                  {data.payments.map((payment) => {
                    const destination = DESTINATION_META[payment.destination];
                    return (
                      <li key={payment.paymentId} className="flex items-center gap-3 px-3 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-semibold text-slate-800">
                            {payment.customer || 'Клиент'}
                            {payment.invoiceId ? (
                              <span className="font-normal text-slate-500">
                                {' '}· накл. №{payment.invoiceId}
                                {payment.soldBy ? ` (продал ${payment.soldBy})` : ''}
                              </span>
                            ) : null}
                          </p>
                          <p className="truncate text-[11px] text-slate-500">
                            {formatDateTime(payment.at)} · {methodLabel(payment.method)}
                          </p>
                        </div>
                        <span className={clsx('shrink-0 rounded-md px-1.5 py-px text-[10px] font-semibold', destination.className)}>
                          {destination.label}
                        </span>
                        <span
                          className={clsx(
                            'shrink-0 font-mono text-xs font-black tabular-nums',
                            payment.cancelled ? 'text-slate-400 line-through' : 'text-slate-900',
                          )}
                        >
                          {formatMoney(payment.amount)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              {data.hasMore && (
                <p className="text-[11px] text-slate-500">Показаны последние 200 оплат; итоги — за весь период.</p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
