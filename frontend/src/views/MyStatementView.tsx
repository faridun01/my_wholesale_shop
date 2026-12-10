import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import toast from 'react-hot-toast';
import { AlertCircle, CalendarRange, ChevronDown, FileText, Loader2, RefreshCw, Store } from 'lucide-react';
import { Badge } from '../components/UI';
import StatementActionButtons, { type StatementAction } from '../components/common/StatementActionButtons';
import { useCustomerFinanceRefresh } from '../api/customerFinanceEvents';
import {
  getAllPortalLines,
  getPortalInvoice,
  getPortalLinesPage,
  getPortalSummary,
  type PortalFilter,
  type PortalInvoiceDetails,
  type PortalLine,
  type PortalStatementItem,
  type PortalStatusFilter,
  type PortalSummary,
} from '../api/portal.api';
import {
  buildStatementRow,
  buildStatementRows,
  formatStatementDate,
  statementStatusLabel,
  sumStatementRows,
  STATEMENT_EPSILON,
  UNPAID_SCOPE_LABEL,
  type StatementCustomer,
  type StatementRow,
  type StatementSourceInvoice,
  type StatementStatus,
} from '../utils/customerStatement';
import { formatCount, formatMoney, toLocalDateKey } from '../utils/format';
import { isGoodsReturnPaymentAdjustment } from '../utils/financial';

const PAGE_SIZE = 50;

type DetailsState = { state: 'loading' } | { state: 'error' } | { state: 'ready'; invoice: PortalInvoiceDetails };

const errorMessage = (error: any, fallback: string) => error?.response?.data?.error || fallback;

type PeriodPreset = 'all' | 'month' | 'prevMonth' | 'quarter' | 'year' | 'custom';

const periodOptions: Array<{ key: PeriodPreset; label: string }> = [
  { key: 'all', label: 'Всё время' },
  { key: 'month', label: 'Этот месяц' },
  { key: 'prevMonth', label: 'Прошлый месяц' },
  { key: 'quarter', label: '3 месяца' },
  { key: 'year', label: 'Этот год' },
  { key: 'custom', label: 'Свой период' },
];

const statusOptions: Array<{ key: PortalStatusFilter; label: string }> = [
  { key: 'all', label: 'Все' },
  { key: 'debt', label: 'С долгом' },
  { key: 'paid', label: 'Оплаченные' },
];

const statusBadgeVariant: Record<StatementStatus, 'success' | 'warning' | 'danger'> = {
  paid: 'success',
  partial: 'warning',
  unpaid: 'danger',
};

const getPresetRange = (preset: PeriodPreset, today = new Date()): { from?: string; to?: string } => {
  const year = today.getFullYear();
  const month = today.getMonth();
  if (preset === 'month') return { from: toLocalDateKey(new Date(year, month, 1)), to: toLocalDateKey(today) };
  if (preset === 'prevMonth') {
    return { from: toLocalDateKey(new Date(year, month - 1, 1)), to: toLocalDateKey(new Date(year, month, 0)) };
  }
  if (preset === 'quarter') return { from: toLocalDateKey(new Date(year, month - 2, 1)), to: toLocalDateKey(today) };
  if (preset === 'year') return { from: toLocalDateKey(new Date(year, 0, 1)), to: toLocalDateKey(today) };
  return {};
};

const formatDateKey = (key?: string) => (key ? formatStatementDate(`${key}T00:00:00`) : '');

const formatItemQuantity = (item: PortalStatementItem) => {
  const packages = Number(item.packageQuantity || 0);
  const extra = Number(item.extraUnitQuantity || 0);
  const baseUnit = item.baseUnitNameSnapshot || 'шт';
  if (packages > 0 && item.packageNameSnapshot) {
    return [`${formatCount(packages)} ${item.packageNameSnapshot}`, extra > 0 ? `${formatCount(extra)} ${baseUnit}` : '']
      .filter(Boolean)
      .join(' + ');
  }
  return `${formatCount(item.quantity)} ${baseUnit}`;
};

const chipClass = (active: boolean) =>
  clsx(
    'shrink-0 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all active:scale-[0.97]',
    active ? 'bg-slate-900 text-white shadow-xs' : 'border border-slate-200/80 bg-white text-slate-600 hover:bg-slate-50',
  );

/**
 * The customer's own reconciliation statement: what was bought, paid and is still owed,
 * filterable by period, status and warehouse, and downloadable as a PDF at any time.
 * The server filters, totals and pages it: the page costs the same with ten invoices or
 * ten thousand.
 */
export default function MyStatementView() {
  // null until the first answer: the page opens on the invoices still owed on, if any.
  const [status, setStatus] = useState<PortalStatusFilter | null>(null);
  const [period, setPeriod] = useState<PeriodPreset>('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [warehouseId, setWarehouseId] = useState<number | null>(null);
  const [summary, setSummary] = useState<PortalSummary | null>(null);
  const [lines, setLines] = useState<PortalLine[]>([]);
  const [pagesLoaded, setPagesLoaded] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<number, DetailsState>>({});
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [busy, setBusy] = useState<StatementAction | null>(null);
  // Only the newest request may update the page: filters can change faster than answers come.
  const latestRequest = useRef(0);

  const range = useMemo(
    () => (period === 'custom' ? { from: customFrom || undefined, to: customTo || undefined } : getPresetRange(period)),
    [period, customFrom, customTo],
  );
  const isRangeInvalid = Boolean(range.from && range.to && range.from > range.to);
  const filter = useMemo<PortalFilter | null>(
    () => (status && !isRangeInvalid ? { ...range, status, warehouseId } : null),
    [range, status, warehouseId, isRangeInvalid],
  );
  const filterKey = JSON.stringify(filter);

  const chooseOpeningStatus = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const opening = await getPortalSummary({ status: 'all' });
      setStatus(opening.overall.balance > STATEMENT_EPSILON ? 'debt' : 'all');
    } catch (error) {
      setLoadError(errorMessage(error, 'Не удалось загрузить акт сверки'));
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void chooseOpeningStatus();
  }, [chooseOpeningStatus]);

  /** The figures and the first rows of the filter; a refresh keeps as many rows as were shown. */
  const loadFirst = useCallback(async (current: PortalFilter, keepRows = 0) => {
    const request = ++latestRequest.current;
    const pages = Math.max(1, Math.ceil(keepRows / PAGE_SIZE));
    if (!keepRows) setIsLoading(true);
    try {
      const [nextSummary, first] = await Promise.all([
        getPortalSummary(current),
        getPortalLinesPage(current, 1, Math.min(pages * PAGE_SIZE, 1000)),
      ]);
      if (request !== latestRequest.current) return;
      setSummary(nextSummary);
      setLines(first.rows);
      setPagesLoaded(Math.ceil(first.rows.length / PAGE_SIZE) || 1);
      setHasMore(first.hasMore);
      setLoadError(null);
    } catch (error) {
      if (request === latestRequest.current) setLoadError(errorMessage(error, 'Не удалось загрузить акт сверки'));
    } finally {
      if (request === latestRequest.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!filter) return;
    setExpandedId(null);
    void loadFirst(filter);
    // filterKey stands for filter
  }, [filterKey, loadFirst]);

  // Coming back to the page (e.g. after paying) reloads it, so the debt shown and the PDF
  // are always the database's current figures.
  useCustomerFinanceRefresh(() => {
    if (!filter) return;
    setDetails({});
    void loadFirst(filter, lines.length);
  });

  const loadMore = async () => {
    if (!filter || isLoadingMore || !hasMore) return;
    const request = latestRequest.current;
    setIsLoadingMore(true);
    try {
      const next = await getPortalLinesPage(filter, pagesLoaded + 1, PAGE_SIZE);
      if (request !== latestRequest.current) return;
      // A new invoice moves the list down by one: drop the repeated row instead of showing it twice.
      setLines((current) => {
        const seen = new Set(current.map((line) => line.id));
        return [...current, ...next.rows.filter((line) => !seen.has(line.id))];
      });
      setPagesLoaded((count) => count + 1);
      setHasMore(next.hasMore);
    } catch (error) {
      toast.error(errorMessage(error, 'Не удалось загрузить накладные'));
    } finally {
      setIsLoadingMore(false);
    }
  };

  const loadDetails = async (id: number) => {
    setDetails((current) => ({ ...current, [id]: { state: 'loading' } }));
    try {
      const invoice = await getPortalInvoice(id);
      setDetails((current) => ({ ...current, [id]: { state: 'ready', invoice } }));
    } catch {
      setDetails((current) => ({ ...current, [id]: { state: 'error' } }));
    }
  };

  const toggleInvoice = (id: number) => {
    setExpandedId((current) => (current === id ? null : id));
    const known = details[id];
    if (!known || known.state === 'error') void loadDetails(id);
  };

  const rows = useMemo(() => lines.map((line) => buildStatementRow(line as StatementSourceInvoice)), [lines]);
  const overall = summary?.overall ?? { count: 0, amount: 0, paid: 0, returned: 0, balance: 0 };
  const visibleTotals = summary?.period ?? { count: 0, amount: 0, paid: 0, returned: 0, balance: 0 };
  const statusCounts = summary?.counts ?? { all: 0, debt: 0, paid: 0 };
  const warehouses = summary?.warehouses ?? [];

  const periodLabel = useMemo(() => {
    const parts: string[] = [];
    if (range.from || range.to) {
      parts.push(`${formatDateKey(range.from) || '…'} – ${formatDateKey(range.to) || formatStatementDate(new Date())}`);
    } else {
      parts.push('за всё время');
    }
    const warehouseName = warehouses.find((warehouse) => warehouse.id === warehouseId)?.name;
    if (warehouseName) parts.push(`склад: ${warehouseName}`);
    return parts.filter(Boolean).join(', ');
  }, [range, warehouseId, warehouses]);

  const handleAction = async (action: StatementAction) => {
    if (!summary || !filter || busy) return;
    if (visibleTotals.count === 0) {
      toast.error('По выбранным фильтрам накладных нет');
      return;
    }
    if (visibleTotals.count > summary.exportMaxLines) {
      toast.error(`В акте ${formatCount(visibleTotals.count)} накладных — больше ${formatCount(summary.exportMaxLines)}. Выберите период короче.`);
      return;
    }

    setBusy(action);
    try {
      // Every line of the filter, fetched now: the act always has the current figures.
      const allLines = (await getAllPortalLines(filter)) as StatementSourceInvoice[];
      const totals = sumStatementRows(buildStatementRows(allLines));
      const statementCustomer: StatementCustomer = {
        id: summary.customer.id,
        name: summary.customer.name,
        phone: summary.customer.phone || undefined,
        purchasedTotal: totals.amount,
        paidTotal: totals.paid,
        debtTotal: totals.balance,
        statusLabel: '',
        invoices: allLines,
        periodLabel,
        scopeLabel: status === 'debt' ? UNPAID_SCOPE_LABEL : status === 'paid' ? 'только оплаченные' : undefined,
        currentDebt: overall.balance,
      };
      if (action === 'download') {
        const { downloadReconciliationPdf } = await import('../utils/print/reconciliationPdf');
        await downloadReconciliationPdf({ customers: [statementCustomer], includeOverview: false });
        toast.success('Акт сверки скачан');
        return;
      }
      const { printCustomerReconciliationBatch } = await import('../utils/print/customerInvoicePrint');
      const result = printCustomerReconciliationBatch({
        customers: [statementCustomer],
        filterLabel: periodLabel,
        sortLabel: 'По дате',
        includeOverview: false,
      });
      if (!result.ok) toast.error('Не удалось подготовить акт сверки');
    } catch {
      toast.error('Не удалось подготовить акт сверки');
    } finally {
      setBusy(null);
    }
  };

  const retry = () => {
    if (filter) void loadFirst(filter);
    else void chooseOpeningStatus();
  };

  if (!summary && isLoading && !loadError) {
    return (
      <div className="app-page-shell min-h-full space-y-3" aria-busy="true">
        {[0, 1, 2].map((index) => (
          <div key={index} className="h-24 animate-pulse rounded-2xl bg-slate-100" />
        ))}
      </div>
    );
  }

  if (loadError && !summary) {
    return (
      <div className="app-page-shell min-h-full">
        <div className="mx-auto mt-10 max-w-md rounded-2xl border border-rose-200 bg-rose-50 p-5 text-center">
          <AlertCircle className="mx-auto text-rose-500" size={28} />
          <p className="mt-2 text-sm font-semibold text-rose-800">{loadError}</p>
          <button
            type="button"
            onClick={retry}
            className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-slate-900 px-4 py-2 text-xs font-semibold text-white active:scale-[0.97]"
          >
            <RefreshCw size={14} />
            Повторить
          </button>
        </div>
      </div>
    );
  }

  const hasDebt = overall.balance > STATEMENT_EPSILON;

  return (
    <div className="app-page-shell min-h-full font-sans">
      <div className="mx-auto max-w-4xl space-y-4">
        {/* Title + actions */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-slate-900 lg:text-2xl">Акт сверки</h1>
            <p className="mt-0.5 truncate text-xs text-slate-500">{summary?.customer.name}</p>
          </div>
          <StatementActionButtons
            busy={busy}
            onDownload={() => handleAction('download')}
            onPrint={() => handleAction('print')}
            disabled={!summary || visibleTotals.count === 0}
            downloadLabel="Скачать акт PDF"
            printLabel="Печать"
            className="[&>button]:flex-1 sm:[&>button]:flex-none"
          />
        </div>

        {/* Debt today */}
        <div
          className={clsx(
            'rounded-2xl border p-4 shadow-xs',
            hasDebt ? 'border-rose-200 bg-rose-50' : 'border-emerald-200 bg-emerald-50',
          )}
        >
          <p className={clsx('text-xs font-semibold', hasDebt ? 'text-rose-700' : 'text-emerald-700')}>
            {hasDebt ? 'Ваш долг на сегодня' : 'Долгов нет'}
          </p>
          <p className={clsx('mt-1 text-2xl font-bold tracking-tight', hasDebt ? 'text-rose-700' : 'text-emerald-700')}>
            {formatMoney(overall.balance)}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            Всего покупок: <span className="font-semibold">{formatMoney(overall.amount)}</span> · Оплачено:{' '}
            <span className="font-semibold">{formatMoney(overall.paid)}</span>
          </p>
        </div>

        {/* Filters */}
        <div className="space-y-3 rounded-2xl border border-slate-200/70 bg-white p-3 shadow-xs sm:p-4">
          <div>
            <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              <CalendarRange size={13} /> Период
            </p>
            <div className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 sm:flex-wrap">
              {periodOptions.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={period === option.key}
                  onClick={() => setPeriod(option.key)}
                  className={chipClass(period === option.key)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {period === 'custom' && (
              <div className="mt-2 grid grid-cols-2 gap-2 sm:max-w-sm">
                <label className="text-[11px] font-semibold text-slate-500">
                  С
                  <input
                    type="date"
                    value={customFrom}
                    max={customTo || undefined}
                    onChange={(event) => setCustomFrom(event.target.value)}
                    className="mt-0.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 outline-none focus:border-slate-400 focus:bg-white"
                  />
                </label>
                <label className="text-[11px] font-semibold text-slate-500">
                  По
                  <input
                    type="date"
                    value={customTo}
                    min={customFrom || undefined}
                    onChange={(event) => setCustomTo(event.target.value)}
                    className="mt-0.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 outline-none focus:border-slate-400 focus:bg-white"
                  />
                </label>
                {isRangeInvalid && (
                  <p role="alert" className="col-span-2 text-xs font-medium text-rose-600">
                    Дата «С» позже даты «По».
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5">
              {statusOptions.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={status === option.key}
                  onClick={() => setStatus(option.key)}
                  disabled={!status}
                  className={chipClass(status === option.key)}
                >
                  {option.label} <span className="opacity-70">({statusCounts[option.key]})</span>
                </button>
              ))}
            </div>
            {warehouses.length > 1 && (
              <label className="flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700">
                <Store size={13} className="shrink-0 text-slate-400" />
                <span className="sr-only">Склад</span>
                <select
                  value={warehouseId ?? ''}
                  onChange={(event) => setWarehouseId(event.target.value ? Number(event.target.value) : null)}
                  className="min-w-0 cursor-pointer bg-transparent outline-none"
                >
                  <option value="">Все склады</option>
                  {warehouses.map((warehouse) => (
                    <option key={warehouse.id} value={warehouse.id}>
                      {warehouse.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {/* Totals of what is shown — exactly what the PDF will contain */}
          <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-50 p-2.5 text-center">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Куплено</p>
              <p className="truncate text-sm font-bold text-slate-900">{formatMoney(visibleTotals.amount)}</p>
            </div>
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Оплачено</p>
              <p className="truncate text-sm font-bold text-emerald-700">{formatMoney(visibleTotals.paid)}</p>
            </div>
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Остаток</p>
              <p className={clsx('truncate text-sm font-bold', visibleTotals.balance > STATEMENT_EPSILON ? 'text-rose-600' : 'text-slate-900')}>
                {formatMoney(visibleTotals.balance)}
              </p>
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            Накладных: {formatCount(visibleTotals.count)} · {periodLabel}. В PDF попадёт ровно этот список.
          </p>
          {loadError && (
            <p role="alert" className="flex items-center justify-between gap-2 rounded-xl bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
              {loadError}
              <button type="button" onClick={retry} className="shrink-0 font-semibold underline">Повторить</button>
            </p>
          )}
        </div>

        {/* Invoices: newest first, a page at a time */}
        {isLoading && rows.length === 0 ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1].map((index) => (
              <div key={index} className="h-24 animate-pulse rounded-2xl bg-slate-100" />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-10 text-center">
            <FileText className="mx-auto text-slate-300" size={28} />
            <p className="mt-2 text-sm font-semibold text-slate-700">Накладных нет</p>
            <p className="mt-1 text-xs text-slate-500">Измените период или фильтр.</p>
          </div>
        ) : (
          <div className={clsx('space-y-2 transition-opacity', isLoading && 'opacity-60')} aria-busy={isLoading}>
            <ul className="space-y-2">
              {rows.map((row) => (
                <InvoiceCard
                  key={row.id}
                  row={row}
                  details={details[row.id]}
                  isExpanded={expandedId === row.id}
                  onToggle={() => toggleInvoice(row.id)}
                  onRetry={() => void loadDetails(row.id)}
                />
              ))}
            </ul>
            {hasMore && (
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={isLoadingMore}
                aria-busy={isLoadingMore}
                className="flex w-full items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white py-3 text-sm font-semibold text-slate-700 shadow-xs transition-all hover:bg-slate-50 active:scale-[0.99] disabled:opacity-70"
              >
                {isLoadingMore && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
                {isLoadingMore ? 'Загрузка…' : `Показать ещё (показано ${formatCount(rows.length)} из ${formatCount(visibleTotals.count)})`}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function InvoiceCard({
  row,
  details,
  isExpanded,
  onToggle,
  onRetry,
}: {
  row: StatementRow;
  details?: DetailsState;
  isExpanded: boolean;
  onToggle: () => void;
  onRetry: () => void;
}) {
  const invoice = details?.state === 'ready' ? details.invoice : undefined;
  // Goods-return adjustments are shown under «Возвраты», not as payments; a reversal stays.
  const payments = (invoice?.paymentEvents || []).filter((payment) => !isGoodsReturnPaymentAdjustment(payment));
  return (
    <li className="overflow-hidden rounded-2xl border border-slate-200/70 bg-white shadow-xs">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isExpanded}
        className="w-full p-3 text-left transition-colors hover:bg-slate-50 active:bg-slate-100 sm:p-4"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-bold text-slate-900">{row.document}</p>
            <p className="mt-0.5 truncate text-xs text-slate-500">
              {formatStatementDate(row.createdAt)} · {row.warehouseName}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Badge variant={statusBadgeVariant[row.status]}>{statementStatusLabel[row.status]}</Badge>
            <ChevronDown size={16} className={clsx('text-slate-400 transition-transform', isExpanded && 'rotate-180')} />
          </div>
        </div>
        <div className="mt-2.5 grid grid-cols-3 gap-2">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Сумма</p>
            <p className="truncate text-sm font-semibold text-slate-900">{formatMoney(row.amount)}</p>
          </div>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Оплачено</p>
            <p className="truncate text-sm font-semibold text-emerald-700">{formatMoney(row.paid)}</p>
          </div>
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Остаток</p>
            <p className={clsx('truncate text-sm font-semibold', row.balance > STATEMENT_EPSILON ? 'text-rose-600' : 'text-slate-900')}>
              {formatMoney(row.balance)}
            </p>
          </div>
        </div>
        {row.returned > STATEMENT_EPSILON && (
          <p className="mt-1.5 text-[11px] text-slate-500">Возврат: {formatMoney(row.returned)} (уже учтён в сумме)</p>
        )}
      </button>

      {isExpanded && details?.state === 'loading' && (
        <div className="flex items-center gap-2 border-t border-slate-100 bg-slate-50/60 p-3 text-xs text-slate-500 sm:p-4">
          <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Загрузка товаров и оплат…
        </div>
      )}
      {isExpanded && details?.state === 'error' && (
        <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-rose-50 p-3 text-xs text-rose-700 sm:p-4">
          Не удалось загрузить накладную
          <button type="button" onClick={onRetry} className="font-semibold underline">Повторить</button>
        </div>
      )}
      {isExpanded && invoice && (
        <div className="space-y-3 border-t border-slate-100 bg-slate-50/60 p-3 sm:p-4">
          <div>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Товары</p>
            <ul className="divide-y divide-slate-100 rounded-xl border border-slate-100 bg-white">
              {invoice.items.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-3 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-800">{item.name}</p>
                    <p className="text-slate-500">
                      {formatItemQuantity(item)} × {formatMoney(item.sellingPrice)}
                      {Number(item.returnedQty || 0) > 0 && ` · возвращено ${formatCount(item.returnedQty)}`}
                    </p>
                  </div>
                  <p className="shrink-0 font-semibold text-slate-900">{formatMoney(item.totalPrice)}</p>
                </li>
              ))}
            </ul>
          </div>
          {payments.length > 0 && (
            <div>
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Оплаты</p>
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-100 bg-white">
                {payments.map((payment) => (
                  <li key={payment.id} className="flex items-center justify-between px-3 py-2 text-xs">
                    <span className="text-slate-600">
                      {formatStatementDate(payment.createdAt)}
                      {Number(payment.amount) < 0 ? ' · отмена оплаты' : ''}
                    </span>
                    <span className={clsx('font-semibold', Number(payment.amount) < 0 ? 'text-rose-600' : 'text-emerald-700')}>
                      {formatMoney(payment.amount)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {invoice.returnEvents.length > 0 && (
            <div>
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Возвраты</p>
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-100 bg-white">
                {invoice.returnEvents.map((itemReturn) => (
                  <li key={itemReturn.id} className="flex items-center justify-between px-3 py-2 text-xs">
                    <span className="text-slate-600">{formatStatementDate(itemReturn.createdAt)}</span>
                    <span className="font-semibold text-slate-900">{formatMoney(itemReturn.totalValue)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
