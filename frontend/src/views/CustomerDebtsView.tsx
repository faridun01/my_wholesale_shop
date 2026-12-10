import { decimal } from '../utils/financial';
import React, { useEffect, useMemo, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { AlertCircle, CheckCircle2, Clock, Phone, Search, Store, X } from 'lucide-react';
import { clsx } from 'clsx';
import toast from 'react-hot-toast';
import { Badge, Card } from '../components/UI';
import PaginationControls from '../components/common/PaginationControls';
import { getCustomerHistory, getCustomers } from '../api/customers.api';
import { useCustomerFinanceRefresh } from '../api/customerFinanceEvents';
import { getWarehouses } from '../api/warehouses.api';
import { formatCount, formatMoney, toLocalDateKey } from '../utils/format';
import { filterWarehousesForUser, getCurrentUser, getUserWarehouseId, isAdminUser } from '../utils/userAccess';
import {
  customerMatchesPaymentFilter,
  customerPaymentStatusMeta,
  getCustomerDebtTotal,
  getCustomerInvoicesByStatus,
  getCustomerPaidTotalByFilter,
  getCustomerPaidTotal,
  getCustomerPaymentStatus,
  getCustomerPurchasedTotalByFilter,
  getCustomerPurchasedTotal,
  hasCustomerPurchases,
  compareCustomersForSort,
  customerSortOptions,
  type CustomerSortMode,
  type DebtCustomer,
} from '../utils/customerDebt';
import { printCustomerReconciliationBatch } from '../utils/print/customerInvoicePrint';
import { type StatementAction } from '../components/common/StatementActionButtons';
import StatementExportDialog, { StatementExportTrigger } from '../components/common/StatementExportDialog';
import {
  UNPAID_SCOPE_LABEL,
  buildStatementRow,
  buildStatementRows,
  onlyUnpaidInvoices,
  sumStatementRows,
  toFileNamePart,
  withLineTotals,
  type StatementCustomer,
  type StatementSourceInvoice,
} from '../utils/customerStatement';
import { allSettledWithConcurrency } from '../utils/async';

const pageSize = 10;
const PAYMENT_EPSILON = 0.01;
const HISTORY_FETCH_CONCURRENCY = 6;

type DebtFilter = 'all' | 'paid' | 'partial' | 'unpaid';

type StatementInvoice = {
  id: number;
  createdAt: string;
  totalAmount: number;
  discount: number;
  netAmount: number;
  paidAmount: number;
  returnedAmount: number;
  status?: string;
  invoiceBalance: number;
  warehouse?: { id?: number; name?: string };
  items?: any[];
  paymentEvents?: any[];
  returnEvents?: any[];
};

const getDebtFilterLabel = (filter: Exclude<DebtFilter, 'all'>) => {
  if (filter === 'paid') {
    return 'Оплачено';
  }

  if (filter === 'partial') {
    return 'Частично оплачено';
  }

  return 'Не оплачено';
};

const filterTabs: Array<{ key: DebtFilter; label: string }> = [
  { key: 'all', label: 'Все' },
  { key: 'paid', label: 'Оплачено' },
  { key: 'partial', label: 'Частично' },
  { key: 'unpaid', label: 'Не оплачено' },
];

const sortOptions = customerSortOptions;
type SortMode = CustomerSortMode;

const sectionTabClassName = ({ isActive }: { isActive: boolean }) =>
  [
    'inline-flex items-center rounded-full px-3 py-1.5 sm:px-4 sm:py-2 text-xs font-semibold transition-all',
    isActive ? 'bg-slate-900 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
  ].join(' ');

export default function CustomerDebtsView() {
  const user = useMemo(() => getCurrentUser(), []);
  const isAdmin = isAdminUser(user);
  const defaultWarehouseId = getUserWarehouseId(user);
  const [customers, setCustomers] = useState<DebtCustomer[]>([]);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [selectedWarehouseId, setSelectedWarehouseId] = useState<string>(() => {
    const saved = localStorage.getItem('dashboard_selected_warehouse_id');
    if (saved !== null) {
      return saved;
    }
    if (!isAdmin && defaultWarehouseId) {
      return String(defaultWarehouseId);
    }
    return '';
  });
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<DebtFilter>('all');
  const [sortBy, setSortBy] = useState<SortMode>('debt');
  const [currentPage, setCurrentPage] = useState(1);
  const [statementBusy, setStatementBusy] = useState<StatementAction | null>(null);
  const [isStatementDialogOpen, setIsStatementDialogOpen] = useState(false);
  const [statementSort, setStatementSort] = useState<SortMode>('debt');
  const [customerHistories, setCustomerHistories] = useState<Record<number, StatementInvoice[]>>({});

  const handleWarehouseSelect = (id: string) => {
    setSelectedWarehouseId(id);
    localStorage.setItem('dashboard_selected_warehouse_id', id);
  };

  const formatMoneyByRole = (value: unknown) => {
    if (!isAdmin) {
      return 'Скрыто';
    }

    return formatMoney(value);
  };

  useEffect(() => {
    getWarehouses()
      .then((data) => {
        const items = Array.isArray(data) ? data : [];
        const filtered = filterWarehousesForUser(items, user);
        setWarehouses(filtered);
        if (filtered.length === 1) {
          const singleId = String(filtered[0].id);
          setSelectedWarehouseId(singleId);
          localStorage.setItem('dashboard_selected_warehouse_id', singleId);
        }
      })
      .catch(console.error);
  }, [isAdmin, user]);

  const fetchCustomers = async () => {
    try {
      const data = await getCustomers({ force: true, warehouseId: selectedWarehouseId });
      const list: DebtCustomer[] = Array.isArray(data) ? data : [];
      setCustomers(list);
      return list;
    } catch {
      toast.error('Ошибка при загрузке клиентов');
      return null;
    }
  };

  useEffect(() => {
    // Invoice lines loaded for another warehouse must not be shown under this one.
    setCustomerHistories({});
    fetchCustomers();
  }, [selectedWarehouseId]);

  // After a payment, sale, edit or return — here, in another tab or by a colleague — the
  // list is reloaded; the visible invoice lines follow through visibleHistoryKey.
  useCustomerFinanceRefresh(() => {
    fetchCustomers();
  }, { liveCashEvents: isAdmin });

  const customersWithPurchases = useMemo(
    () => customers.filter((customer) => hasCustomerPurchases(customer)),
    [customers],
  );

  // The page's search and status tab; also applied to a freshly loaded list for the act.
  const applyViewFilters = (list: DebtCustomer[]) => {
    const normalizedSearch = searchTerm.trim().toLowerCase();

    return list.filter((customer) => {
      if (!hasCustomerPurchases(customer)) {
        return false;
      }
      const matchesSearch =
        !normalizedSearch ||
        String(customer.name || '').toLowerCase().includes(normalizedSearch) ||
        String(customer.phone || '').includes(normalizedSearch);

      if (!matchesSearch) {
        return false;
      }

      if (statusFilter === 'all' || !isAdmin) {
        return true;
      }

      return customerMatchesPaymentFilter(customer, statusFilter);
    });
  };

  const filteredCustomers = useMemo(
    () => applyViewFilters(customers),
    // applyViewFilters reads exactly these
    [customers, isAdmin, searchTerm, statusFilter],
  );

  const filterCounts = useMemo(
    () => ({
      all: customersWithPurchases.length,
      paid: customersWithPurchases.filter((customer) => customerMatchesPaymentFilter(customer, 'paid')).length,
      partial: customersWithPurchases.filter((customer) => customerMatchesPaymentFilter(customer, 'partial')).length,
      unpaid: customersWithPurchases.filter((customer) => customerMatchesPaymentFilter(customer, 'unpaid')).length,
    }),
    [customersWithPurchases],
  );

  const sortedCustomers = useMemo(() => {
    return [...filteredCustomers].sort((a, b) => {
      if (statusFilter !== 'all') {
        const matchingInvoiceDiff = getCustomerInvoicesByStatus(b, statusFilter) - getCustomerInvoicesByStatus(a, statusFilter);
        if (matchingInvoiceDiff !== 0) {
          return matchingInvoiceDiff;
        }
      }

      return compareCustomersForSort(a, b, sortBy);
    });
  }, [filteredCustomers, sortBy, statusFilter]);

  const summary = useMemo(() => {
    if (statusFilter === 'all') {
      return filteredCustomers.reduce(
        (acc, customer) => {
          acc.totalDebt = decimal(acc.totalDebt).plus(decimal(getCustomerDebtTotal(customer))).toNumber();
          acc.totalPaid = decimal(acc.totalPaid).plus(decimal(getCustomerPaidTotal(customer))).toNumber();

          if (customerMatchesPaymentFilter(customer, 'paid')) {
            acc.fullyPaidCount += 1;
          }

          if (customerMatchesPaymentFilter(customer, 'partial')) {
            acc.partialCount += 1;
          }

          if (customerMatchesPaymentFilter(customer, 'unpaid')) {
            acc.unpaidCount += 1;
          }

          return acc;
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

    return filteredCustomers.reduce(
      (acc, customer) => {
        const purchasedTotal = getCustomerPurchasedTotalByFilter(customer, statusFilter);
        const paidTotal = getCustomerPaidTotalByFilter(customer, statusFilter);
        const debtTotal = Math.max(0, decimal(purchasedTotal).minus(decimal(paidTotal)).toNumber());

        acc.totalDebt = decimal(acc.totalDebt).plus(decimal(debtTotal)).toNumber();
        acc.totalPaid = decimal(acc.totalPaid).plus(decimal(paidTotal)).toNumber();

        if (statusFilter === 'paid') {
          acc.fullyPaidCount += 1;
        } else if (statusFilter === 'partial') {
          acc.partialCount += 1;
        } else {
          acc.unpaidCount += 1;
        }

        return acc;
      },
      {
        totalDebt: 0,
        totalPaid: 0,
        fullyPaidCount: 0,
        partialCount: 0,
        unpaidCount: 0,
      },
    );
  }, [filteredCustomers, statusFilter]);
  const totalPages = Math.max(1, Math.ceil(sortedCustomers.length / pageSize));
  const paginatedCustomers = useMemo(
    () => sortedCustomers.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [currentPage, sortedCustomers],
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, statusFilter, sortBy]);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  // Changes only when the visible customers or their figures change: a focus refresh that
  // returns the same numbers does not reload every visible customer's full history.
  const visibleHistoryKey = paginatedCustomers
    .map((customer) => `${customer.id}:${customer.balance}:${customer.total_paid}:${customer.invoice_count}`)
    .join('|');

  useEffect(() => {
    if (!isAdmin || paginatedCustomers.length === 0) {
      return;
    }

    let isCancelled = false;

    const fetchVisibleHistories = async () => {
      const results = await Promise.allSettled(
        paginatedCustomers.map(async (customer) => ({
          customerId: customer.id,
          invoices: (await getCustomerHistory(customer.id, { warehouseId: selectedWarehouseId })) as StatementInvoice[],
        })),
      );

      if (isCancelled) {
        return;
      }

      setCustomerHistories((prev) => {
        const next = { ...prev };
        results.forEach((result) => {
          if (result.status === 'fulfilled') {
            next[result.value.customerId] = Array.isArray(result.value.invoices) ? result.value.invoices : [];
          }
        });
        return next;
      });
    };

    fetchVisibleHistories();

    return () => {
      isCancelled = true;
    };
    // paginatedCustomers is read through visibleHistoryKey, which captures what matters.
  }, [isAdmin, visibleHistoryKey, selectedWarehouseId]);

  // Every figure below comes from the shared statement rule (utils/customerStatement), the
  // same one the server applies to the customer list, so the screen and the act agree.
  const getInvoicesTotals = (invoices: StatementInvoice[]) =>
    sumStatementRows(buildStatementRows(invoices as unknown as StatementSourceInvoice[]));
  const getInvoicesNetTotal = (invoices: StatementInvoice[]) => getInvoicesTotals(invoices).amount;
  const getInvoicesPaidTotal = (invoices: StatementInvoice[]) => getInvoicesTotals(invoices).paid;
  const getInvoicesDebtTotal = (invoices: StatementInvoice[]) => getInvoicesTotals(invoices).balance;
  const getStatementInvoiceStatus = (invoice: StatementInvoice): Exclude<DebtFilter, 'all'> =>
    buildStatementRow(invoice as unknown as StatementSourceInvoice).status;

  const getVisibleInvoicesForCustomer = (customer: DebtCustomer) => {
    const historyInvoices = customerHistories[customer.id];
    if (!Array.isArray(historyInvoices)) {
      return null;
    }

    return historyInvoices.filter((invoice) => statusFilter === 'all' || getStatementInvoiceStatus(invoice) === statusFilter);
  };

  const selectedWarehouseName =
    warehouses.find((warehouse) => String(warehouse.id) === String(selectedWarehouseId))?.name || '';

  // Sellers get these figures masked to zero; a statement made from them would be false.
  // On the "all" tab the statement lists debtors only; the paid/partial/unpaid tabs keep
  // exactly the customers they show.
  const pickStatementCandidates = (list: DebtCustomer[]) =>
    statusFilter === 'all' ? list.filter((customer) => getCustomerDebtTotal(customer) > PAYMENT_EPSILON) : list;
  const statementCandidates = useMemo(
    () => pickStatementCandidates(filteredCustomers),
    [filteredCustomers, statusFilter],
  );

  const openStatementDialog = () => {
    if (statementCandidates.length === 0) {
      toast.error(statusFilter === 'all' ? 'Нет должников для акта сверки' : 'Нет клиентов для выгрузки');
      return;
    }
    // Starts from the page's order; changing it here affects the act only.
    setStatementSort(sortBy);
    setIsStatementDialogOpen(true);
  };

  const handleStatement = async (action: StatementAction) => {
    if (!isAdmin || statementBusy) return;

    setStatementBusy(action);
    try {
      // Reloaded at the moment of the act so payments made a minute ago are in it, with the
      // same search, tab and warehouse as the page; in the order chosen in the dialog.
      const freshCustomers = await fetchCustomers();
      if (!freshCustomers) return;
      const statementCustomers = pickStatementCandidates(applyViewFilters(freshCustomers)).sort((a, b) =>
        compareCustomersForSort(a, b, statementSort),
      );

      if (statementCustomers.length === 0) {
        toast.error(statusFilter === 'all' ? 'Нет должников для акта сверки' : 'Нет клиентов для выгрузки');
        return;
      }

      const selectedFilter =
        statusFilter === 'all' ? 'Должники' : filterTabs.find((tab) => tab.key === statusFilter)?.label || 'Все';
      const selectedSort = sortOptions.find((option) => option.value === statementSort)?.label || 'Сортировка';
      // The same warehouse as the list on screen, so the act and the page show the same figures.
      const histories = await allSettledWithConcurrency(statementCustomers, HISTORY_FETCH_CONCURRENCY, async (customer) => ({
        customerId: customer.id,
        invoices: (await getCustomerHistory(customer.id, { warehouseId: selectedWarehouseId })) as StatementInvoice[],
      }));

      const failedCount = histories.filter((result) => result.status === 'rejected').length;
      if (failedCount > 0) {
        // A statement missing some customers' invoices would be wrong, not just incomplete.
        toast.error(`Не удалось загрузить накладные ${formatCount(failedCount)} клиентов. Попробуйте ещё раз.`);
        return;
      }

      const historyByCustomerId = histories.reduce<Record<number, StatementInvoice[]>>((acc, result) => {
        if (result.status === 'fulfilled') {
          acc[result.value.customerId] = Array.isArray(result.value.invoices) ? result.value.invoices : [];
        }
        return acc;
      }, {});

      const printableCustomers: StatementCustomer[] = statementCustomers
        .map((customer) => {
          // "Все" (debtors): each sheet lists the invoices still owed on. A status tab
          // lists exactly the invoices of that status.
          const history = historyByCustomerId[customer.id] || [];
          const invoices =
            statusFilter === 'all'
              ? (onlyUnpaidInvoices(history as unknown as StatementSourceInvoice[]) as unknown as StatementInvoice[])
              : history.filter((invoice) => getStatementInvoiceStatus(invoice) === statusFilter);
          const statementCustomer: StatementCustomer = {
            id: customer.id,
            name: customer.name || 'Без имени',
            phone: customer.phone || undefined,
            // Debtors tab: the summary table shows the customer's whole figures (same
            // warehouse scope as the list); the customer's own sheet lists the unpaid
            // invoices, whose remaining total is that same debt.
            purchasedTotal: getCustomerPurchasedTotal(customer),
            paidTotal: getCustomerPaidTotal(customer),
            debtTotal: getCustomerDebtTotal(customer),
            statusLabel:
              statusFilter === 'all'
                ? customerPaymentStatusMeta[getCustomerPaymentStatus(customer)].label
                : getDebtFilterLabel(statusFilter),
            invoices: invoices as unknown as StatementSourceInvoice[],
            currentDebt: statusFilter === 'all' ? undefined : getCustomerDebtTotal(customer),
            scopeLabel: statusFilter === 'all' ? UNPAID_SCOPE_LABEL : getDebtFilterLabel(statusFilter).toLowerCase(),
          };
          // A status tab: the summary row is the total of that status's invoices.
          return statusFilter === 'all' ? statementCustomer : withLineTotals(statementCustomer);
        })
        .filter((customer) => customer.invoices.length > 0);

      if (printableCustomers.length === 0) {
        toast.error(`По фильтру "${selectedFilter}" список пуст`);
        return;
      }

      const subtitle = [selectedFilter, selectedWarehouseName ? `Склад: ${selectedWarehouseName}` : 'Все склады', selectedSort].join(' · ');
      if (action === 'download') {
        const { downloadReconciliationPdf } = await import('../utils/print/reconciliationPdf');
        await downloadReconciliationPdf({
          customers: printableCustomers,
          subtitle,
          fileName: `Акт_сверки_${toFileNamePart(selectedFilter)}_${toLocalDateKey(new Date())}`,
        });
        toast.success('Акт сверки скачан');
        setIsStatementDialogOpen(false);
        return;
      }

      const result = printCustomerReconciliationBatch({
        customers: printableCustomers,
        filterLabel: subtitle,
        sortLabel: selectedSort,
      });

      if (!result.ok) {
        toast.error('Не удалось подготовить акт сверки');
      } else {
        setIsStatementDialogOpen(false);
      }
    } catch {
      toast.error('Не удалось подготовить акт сверки');
    } finally {
      setStatementBusy(null);
    }
  };

  return (
    <div className="app-page-shell min-h-full font-sans">
      <div className="space-y-4 lg:space-y-5">
        {/* Desktop Header */}
        <div className="hidden lg:flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Долги и оплаты</h1>
            <p className="mt-0.5 text-xs text-slate-500">Финансовая аналитика по клиентам на основе оформленных накладных.</p>
            {!isAdmin && (
              <p className="mt-1 text-xs text-amber-600 font-medium">Финансовые суммы и статусы оплаты скрыты для вашей роли.</p>
            )}
          </div>
          <div className="flex items-center gap-3">
            {warehouses.length > 1 && (
              <div className="flex items-center gap-2 rounded-full border border-slate-200/70 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 shadow-xs">
                <Store size={15} className="text-slate-400" />
                <select
                  aria-label="Склад"
                  value={selectedWarehouseId}
                  onChange={(e) => handleWarehouseSelect(e.target.value)}
                  className="bg-transparent outline-none cursor-pointer"
                >
                  {isAdmin && <option value="">Все склады</option>}
                  {warehouses.map((wh) => (
                    <option key={wh.id} value={wh.id}>
                      {wh.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {isAdmin && (
              <StatementExportTrigger
                onClick={openStatementDialog}
                isActive={isStatementDialogOpen}
                disabled={filteredCustomers.length === 0}
              />
            )}
          </div>
        </div>

        {/* Mobile Header Bar: Tabs + Quick Actions */}
        <div className="flex items-center justify-between gap-2 lg:hidden">
          <div className="flex items-center gap-1 rounded-full border border-slate-200/80 bg-white p-1 shadow-xs">
            <NavLink to="/customers" end className={sectionTabClassName}>
              Клиенты
            </NavLink>
            <NavLink to="/customers/debts" className={sectionTabClassName}>
              Долги
            </NavLink>
          </div>

          <div className="flex items-center gap-1.5">
            {warehouses.length > 1 && (
              <div className="flex items-center gap-1 rounded-full border border-slate-200/80 bg-white px-2 py-1 text-xs font-semibold text-slate-700 shadow-xs">
                <Store size={12} className="text-slate-400 shrink-0" />
                <select
                  aria-label="Склад"
                  value={selectedWarehouseId}
                  onChange={(e) => handleWarehouseSelect(e.target.value)}
                  className="bg-transparent outline-none cursor-pointer max-w-[80px] truncate text-[11px]"
                >
                  {isAdmin && <option value="">Все</option>}
                  {warehouses.map((wh) => (
                    <option key={wh.id} value={wh.id}>
                      {wh.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {isAdmin && (
              <StatementExportTrigger
                compact
                onClick={openStatementDialog}
                isActive={isStatementDialogOpen}
                disabled={filteredCustomers.length === 0}
                label="Акт"
              />
            )}
          </div>
        </div>

        {/* Desktop Sub Navigation Tabs */}
        <div className="hidden lg:flex items-center gap-1 rounded-full border border-slate-200/70 bg-white p-1.5 w-fit shadow-xs">
          <NavLink to="/customers" end className={sectionTabClassName}>
            База клиентов
          </NavLink>
          <NavLink to="/customers/debts" className={sectionTabClassName}>
            Долги и оплаты
          </NavLink>
        </div>

        {/* Desktop Metric Summary Cards */}
        <div className="hidden lg:grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="rounded-[28px] border border-slate-200/70 bg-white p-5 shadow-xs">
            <p className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Общий долг</p>
            <p className="mt-2 text-xl font-bold tracking-tight text-rose-600">{formatMoneyByRole(summary.totalDebt)}</p>
          </div>
          <div className="rounded-[28px] border border-slate-200/70 bg-white p-5 shadow-xs">
            <p className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Общая сумма оплат</p>
            <p className="mt-2 text-xl font-bold tracking-tight text-emerald-600">{formatMoneyByRole(summary.totalPaid)}</p>
          </div>
          <div className="rounded-[28px] border border-slate-200/70 bg-white p-5 shadow-xs">
            <p className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Оплачено клиентов</p>
            <p className="mt-2 text-xl font-bold tracking-tight text-slate-900">{isAdmin ? formatCount(summary.fullyPaidCount) : 'Скрыто'}</p>
          </div>
          <div className="rounded-[28px] border border-slate-200/70 bg-white p-5 shadow-xs">
            <p className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Частичная оплата</p>
            <p className="mt-2 text-xl font-bold tracking-tight text-slate-900">{isAdmin ? formatCount(summary.partialCount) : 'Скрыто'}</p>
          </div>
          <div className="rounded-[28px] border border-slate-200/70 bg-white p-5 shadow-xs">
            <p className="text-[10px] font-medium uppercase tracking-wider text-slate-400">Не оплачено</p>
            <p className="mt-2 text-xl font-bold tracking-tight text-slate-900">{isAdmin ? formatCount(summary.unpaidCount) : 'Скрыто'}</p>
          </div>
        </div>

        {/* Mobile Metric Summary: Compact 2-column cards */}
        <div className="grid grid-cols-2 gap-2 lg:hidden">
          <div className="rounded-2xl border border-rose-100 bg-white p-2.5 shadow-xs">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Общий долг</p>
            <p className="mt-0.5 text-base font-bold tracking-tight text-rose-600 truncate">{formatMoneyByRole(summary.totalDebt)}</p>
            {isAdmin && (
              <p className="mt-0.5 text-[10px] text-slate-500">
                С долгом: <span className="font-semibold text-rose-600">{formatCount(summary.unpaidCount + summary.partialCount)}</span>
              </p>
            )}
          </div>
          <div className="rounded-2xl border border-emerald-100 bg-white p-2.5 shadow-xs">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Сумма оплат</p>
            <p className="mt-0.5 text-base font-bold tracking-tight text-emerald-600 truncate">{formatMoneyByRole(summary.totalPaid)}</p>
            {isAdmin && (
              <p className="mt-0.5 text-[10px] text-slate-500">
                Оплачено: <span className="font-semibold text-emerald-600">{formatCount(summary.fullyPaidCount)}</span>
              </p>
            )}
          </div>
        </div>

        {/* Table & Filter Controls Container */}
        <div className="rounded-2xl lg:rounded-[28px] border border-slate-200/70 bg-white p-2.5 sm:p-4 lg:p-5 shadow-xs space-y-3 sm:space-y-4">
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
            {/* Horizontal Filter Tabs */}
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 sm:flex-wrap">
              {(isAdmin ? filterTabs : filterTabs.slice(0, 1)).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setStatusFilter(tab.key)}
                  className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 sm:px-4 sm:py-2 text-xs font-semibold shrink-0 transition-all ${
                    statusFilter === tab.key
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'border border-slate-200/70 bg-[#f4f5fb] text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.2 text-[10px] font-bold ${
                      statusFilter === tab.key
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-200/60 text-slate-600'
                    }`}
                  >
                    {formatCount(filterCounts[tab.key])}
                  </span>
                </button>
              ))}
            </div>

            {/* Search and Sort */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1 sm:w-64">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={15} />
                <input
                  type="text"
                  placeholder="Поиск клиента..."
                  className="w-full rounded-xl sm:rounded-2xl border border-slate-200/70 bg-[#f4f5fb] py-2 sm:py-2.5 pl-10 pr-8 text-xs font-medium text-slate-700 outline-none transition-colors focus:border-slate-300 focus:bg-white"
                  value={searchTerm}
                  onChange={(event) => setSearchTerm(event.target.value)}
                />
                {searchTerm && (
                  <button
                    type="button"
                    onClick={() => setSearchTerm('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                    title="Очистить"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <select
                aria-label="Сортировка"
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as SortMode)}
                className="rounded-xl sm:rounded-2xl border border-slate-200/70 bg-[#f4f5fb] px-3 py-2 sm:py-2.5 text-xs font-medium text-slate-700 outline-none transition-colors focus:border-slate-300 focus:bg-white"
              >
                {sortOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Mobile Customer Debt Cards */}
          <div className="space-y-2 pt-1 md:hidden">
            {paginatedCustomers.length === 0 ? (
              <p className="py-8 text-center text-xs font-medium text-slate-400">
                По текущим фильтрам клиентов не найдено.
              </p>
            ) : (
              paginatedCustomers.map((customer) => {
                const aggregateStatus = getCustomerPaymentStatus(customer);
                const displayStatus = statusFilter === 'all' ? aggregateStatus : statusFilter;
                const warehouseNames =
                  Array.isArray(customer.warehouse_names) && customer.warehouse_names.length > 0
                    ? customer.warehouse_names.join(', ')
                    : '---';
                const visibleHistoryInvoices = getVisibleInvoicesForCustomer(customer);
                const visibleInvoiceCount =
                  visibleHistoryInvoices !== null
                    ? visibleHistoryInvoices.length
                    : statusFilter === 'all'
                      ? Number(customer.invoice_count || 0)
                      : getCustomerInvoicesByStatus(customer, statusFilter);
                const visiblePurchasedTotal =
                  visibleHistoryInvoices !== null
                    ? getInvoicesNetTotal(visibleHistoryInvoices)
                    : getCustomerPurchasedTotalByFilter(customer, statusFilter);
                const visiblePaidTotal =
                  visibleHistoryInvoices !== null
                    ? getInvoicesPaidTotal(visibleHistoryInvoices)
                    : getCustomerPaidTotalByFilter(customer, statusFilter);
                const visibleDebtTotal =
                  visibleHistoryInvoices !== null
                    ? getInvoicesDebtTotal(visibleHistoryInvoices)
                    : statusFilter === 'paid'
                      ? 0
                      : getCustomerDebtTotal(customer);

                return (
                  <div key={`mobile-debt-${customer.id}`} className="rounded-xl sm:rounded-2xl border border-slate-200/80 bg-white p-2.5 sm:p-3 shadow-xs space-y-2">
                    {/* Top Row: Name, Phone & Status Badge */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs sm:text-sm font-bold text-slate-900">{customer.name}</p>
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-500">
                          {customer.phone ? (
                            <a
                              href={`tel:${customer.phone}`}
                              className="flex items-center gap-1 text-slate-600 hover:text-slate-900 hover:underline"
                            >
                              <Phone size={10} className="text-slate-400" />
                              <span>{customer.phone}</span>
                            </a>
                          ) : (
                            <span>{warehouseNames}</span>
                          )}
                          {customer.phone && warehouseNames !== '---' && (
                            <>
                              <span className="text-slate-300">•</span>
                              <span className="truncate text-slate-400">{warehouseNames}</span>
                            </>
                          )}
                        </div>
                      </div>

                      {isAdmin ? (
                        <span
                          className={clsx(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold shrink-0 border',
                            displayStatus === 'paid'
                              ? 'border-emerald-200/80 bg-emerald-50 text-emerald-700'
                              : displayStatus === 'partial'
                                ? 'border-amber-200/80 bg-amber-50 text-amber-700'
                                : 'border-rose-200/80 bg-rose-50 text-rose-700'
                          )}
                        >
                          {displayStatus === 'paid' ? (
                            <CheckCircle2 size={11} />
                          ) : displayStatus === 'partial' ? (
                            <Clock size={11} />
                          ) : (
                            <AlertCircle size={11} />
                          )}
                          <span>
                            {displayStatus === 'paid' ? 'Оплачено' : displayStatus === 'partial' ? 'Частично' : 'Долг'}
                          </span>
                        </span>
                      ) : (
                        <span className="shrink-0 text-xs text-slate-400">Скрыто</span>
                      )}
                    </div>

                    {/* Financial Stats Strip */}
                    <div className="grid grid-cols-3 gap-1 rounded-lg sm:rounded-xl border border-slate-100 bg-[#f8f9fc] p-1.5 sm:p-2 text-center">
                      <div>
                        <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          Купил ({formatCount(visibleInvoiceCount)})
                        </p>
                        <p className="mt-0.5 text-xs sm:text-sm font-bold text-slate-900 truncate">
                          {formatMoneyByRole(visiblePurchasedTotal)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Оплатил</p>
                        <p className="mt-0.5 text-xs sm:text-sm font-bold text-emerald-600 truncate">
                          {formatMoneyByRole(visiblePaidTotal)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-wider text-slate-400">Долг</p>
                        <p
                          className={clsx(
                            'mt-0.5 text-xs sm:text-sm font-bold truncate',
                            isAdmin && visibleDebtTotal > 0 ? 'text-rose-600' : 'text-slate-900'
                          )}
                        >
                          {formatMoneyByRole(visibleDebtTotal)}
                        </p>
                      </div>
                    </div>

                    {/* Footer Row: Last purchase date */}
                    <div className="flex items-center justify-between text-[10px] text-slate-400 px-0.5 pt-0.5">
                      <span>
                        Последняя покупка:{' '}
                        <span className="text-slate-600 font-medium">
                          {customer.last_purchase_at ? new Date(customer.last_purchase_at).toLocaleDateString('ru-RU') : 'Нет'}
                        </span>
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 bg-[#f4f5fb] text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="rounded-l-2xl py-3 px-4">Клиент</th>
                  <th className="py-3 px-4">Склад</th>
                  <th className="py-3 px-4">Телефон</th>
                  <th className="py-3 px-4">Накладных</th>
                  <th className="py-3 px-4">Купил всего</th>
                  <th className="py-3 px-4">Оплатил всего</th>
                  <th className="py-3 px-4">Долг</th>
                  <th className="py-3 px-4">Последняя покупка</th>
                  <th className="rounded-r-2xl py-3 px-4">Статус</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {paginatedCustomers.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-xs font-medium text-slate-400">
                      По текущим фильтрам клиентов не найдено.
                    </td>
                  </tr>
                ) : (
                  paginatedCustomers.map((customer) => {
                    const aggregateStatus = getCustomerPaymentStatus(customer);
                    const displayStatus = statusFilter === 'all' ? aggregateStatus : statusFilter;
                    const statusMeta = customerPaymentStatusMeta[displayStatus];
                    const warehouseNames =
                      Array.isArray(customer.warehouse_names) && customer.warehouse_names.length > 0
                        ? customer.warehouse_names.join(', ')
                        : '---';
                    const visibleHistoryInvoices = getVisibleInvoicesForCustomer(customer);
                    const visibleInvoiceCount =
                      visibleHistoryInvoices !== null
                        ? visibleHistoryInvoices.length
                        : statusFilter === 'all'
                          ? Number(customer.invoice_count || 0)
                          : getCustomerInvoicesByStatus(customer, statusFilter);
                    const visiblePurchasedTotal =
                      visibleHistoryInvoices !== null
                        ? getInvoicesNetTotal(visibleHistoryInvoices)
                        : getCustomerPurchasedTotalByFilter(customer, statusFilter);
                    const visiblePaidTotal =
                      visibleHistoryInvoices !== null
                        ? getInvoicesPaidTotal(visibleHistoryInvoices)
                        : getCustomerPaidTotalByFilter(customer, statusFilter);
                    const visibleDebtTotal =
                      visibleHistoryInvoices !== null
                        ? getInvoicesDebtTotal(visibleHistoryInvoices)
                        : statusFilter === 'paid'
                          ? 0
                          : getCustomerDebtTotal(customer);

                    return (
                      <tr key={customer.id} className="transition-colors hover:bg-slate-50/80">
                        <td className="py-3 px-4 font-semibold text-slate-900">{customer.name}</td>
                        <td className="py-3 px-4 text-slate-500">{warehouseNames}</td>
                        <td className="py-3 px-4 text-slate-500">{customer.phone || '—'}</td>
                        <td className="py-3 px-4 font-medium text-slate-900">{formatCount(visibleInvoiceCount)}</td>
                        <td className="py-3 px-4 font-medium text-slate-900">{formatMoneyByRole(visiblePurchasedTotal)}</td>
                        <td className="py-3 px-4 font-semibold text-emerald-600">{formatMoneyByRole(visiblePaidTotal)}</td>
                        <td className="py-3 px-4 font-semibold">
                          <span className={isAdmin && visibleDebtTotal > 0 ? 'text-rose-600' : 'text-slate-900'}>
                            {formatMoneyByRole(visibleDebtTotal)}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-slate-500">
                          {customer.last_purchase_at ? new Date(customer.last_purchase_at).toLocaleDateString('ru-RU') : 'Нет покупок'}
                        </td>
                        <td className="py-3 px-4">
                          {isAdmin ? (
                            <span
                              title={statusMeta.label}
                              className={clsx(
                                'inline-flex h-7 w-7 items-center justify-center rounded-full border shadow-xs',
                                displayStatus === 'paid'
                                  ? 'border-emerald-200/80 bg-emerald-50 text-emerald-600'
                                  : displayStatus === 'partial'
                                    ? 'border-amber-200/80 bg-amber-50 text-amber-600'
                                    : 'border-rose-200/80 bg-rose-50 text-rose-500'
                              )}
                            >
                              {displayStatus === 'paid' ? (
                                <CheckCircle2 size={15} />
                              ) : displayStatus === 'partial' ? (
                                <Clock size={15} />
                              ) : (
                                <AlertCircle size={15} />
                              )}
                            </span>
                          ) : (
                            <span className="text-slate-400">Скрыто</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <PaginationControls
            currentPage={currentPage}
            totalPages={totalPages}
            totalItems={sortedCustomers.length}
            pageSize={pageSize}
            onPageChange={setCurrentPage}
          />
        </div>
      </div>

      {isAdmin && (
        <StatementExportDialog
          isOpen={isStatementDialogOpen}
          onClose={() => setIsStatementDialogOpen(false)}
          title="Акт сверки"
          summary={
            <>
              {statusFilter === 'all' ? 'Должники' : filterTabs.find((tab) => tab.key === statusFilter)?.label}
              {' · '}
              {selectedWarehouseName ? `Склад: ${selectedWarehouseName}` : 'Все склады'}
              {' · '}
              клиентов: <strong>{statementCandidates.length}</strong>
              {searchTerm.trim() ? <> · поиск: «{searchTerm.trim()}»</> : null}
              <br />
              {statusFilter === 'all'
                ? 'Для каждого клиента — лист с неоплаченными накладными.'
                : 'Для каждого клиента — лист с накладными этого статуса.'}
            </>
          }
          sortOptions={sortOptions}
          sortValue={statementSort}
          onSortChange={setStatementSort}
          busy={statementBusy}
          onPrint={() => handleStatement('print')}
          onDownload={() => handleStatement('download')}
        />
      )}
    </div>
  );
}
