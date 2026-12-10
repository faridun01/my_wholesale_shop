import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import toast from 'react-hot-toast';
import { ArrowUpDown, Check, Download, EyeOff } from 'lucide-react';
import { Button, Modal, SearchInput } from '../UI';

export type PriceListProductRow = {
  id: number;
  name: string;
  /** Unit price, for sorting. */
  price: number;
  category: string;
  pricePerUnit: string;
  unitsPerPackage: string;
  pricePerPackage: string;
};

type PriceListExportModalProps = {
  isOpen: boolean;
  onClose: () => void;
  warehouseName: string;
  /** The products on screen (search and warehouse already applied), in display order. */
  rows: PriceListProductRow[];
};

type PriceListSort = 'screen' | 'name' | 'priceAsc' | 'priceDesc' | 'category';

const sortOptions: Array<{ value: PriceListSort; label: string }> = [
  { value: 'screen', label: 'Как на экране' },
  { value: 'name', label: 'По названию (А–Я)' },
  { value: 'category', label: 'По категориям' },
  { value: 'priceAsc', label: 'Сначала дешёвые' },
  { value: 'priceDesc', label: 'Сначала дорогие' },
];

const SORT_STORAGE_KEY = 'price_list_sort';

const readSort = (): PriceListSort => {
  try {
    const saved = localStorage.getItem(SORT_STORAGE_KEY);
    return sortOptions.some((option) => option.value === saved) ? (saved as PriceListSort) : 'screen';
  } catch {
    return 'screen';
  }
};

const byName = (a: PriceListProductRow, b: PriceListProductRow) => a.name.localeCompare(b.name, 'ru');

const sortRows = (rows: PriceListProductRow[], sort: PriceListSort) => {
  if (sort === 'screen') return rows;
  const sorted = [...rows];
  if (sort === 'name') sorted.sort(byName);
  if (sort === 'priceAsc') sorted.sort((a, b) => a.price - b.price || byName(a, b));
  if (sort === 'priceDesc') sorted.sort((a, b) => b.price - a.price || byName(a, b));
  if (sort === 'category') sorted.sort((a, b) => a.category.localeCompare(b.category, 'ru') || byName(a, b));
  return sorted;
};

// Which products a user keeps out of the price list, remembered on this device so the
// next download starts from the same choice. Only a convenience: losing it is harmless.
const EXCLUDED_STORAGE_KEY = 'price_list_excluded_product_ids';

const readExcludedIds = () => {
  try {
    const parsed = JSON.parse(localStorage.getItem(EXCLUDED_STORAGE_KEY) || '[]');
    return new Set<number>(Array.isArray(parsed) ? parsed.map(Number).filter(Number.isFinite) : []);
  } catch {
    return new Set<number>();
  }
};

const writeExcludedIds = (ids: Set<number>) => {
  try {
    localStorage.setItem(EXCLUDED_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // storage unavailable (private mode): the choice simply is not remembered
  }
};

/**
 * Choose which products go into the price list, then download it. Every product is in by
 * default; unticked ones are left out and stay unticked next time on this device.
 */
export default function PriceListExportModal({ isOpen, onClose, warehouseName, rows }: PriceListExportModalProps) {
  const [excludedIds, setExcludedIds] = useState<Set<number>>(() => readExcludedIds());
  const [search, setSearch] = useState('');
  const [isDownloading, setIsDownloading] = useState(false);
  const [sort, setSort] = useState<PriceListSort>(() => readSort());
  const hasUserChanges = useRef(false);

  useEffect(() => {
    if (isOpen) {
      hasUserChanges.current = false;
      setExcludedIds(readExcludedIds());
      setSearch('');
    }
  }, [isOpen]);

  const changeSort = (next: PriceListSort) => {
    setSort(next);
    try {
      localStorage.setItem(SORT_STORAGE_KEY, next);
    } catch {
      // not remembered in private mode
    }
  };

  // The list below and the PDF are in this order.
  const sortedRows = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const normalizedSearch = search.trim().toLowerCase();
  const visibleRows = useMemo(
    () => (normalizedSearch ? sortedRows.filter((row) => row.name.toLowerCase().includes(normalizedSearch)) : sortedRows),
    [sortedRows, normalizedSearch],
  );
  const selectedRows = useMemo(() => sortedRows.filter((row) => !excludedIds.has(row.id)), [sortedRows, excludedIds]);
  const visibleSelectedCount = visibleRows.filter((row) => !excludedIds.has(row.id)).length;

  // Saved after the user changes the choice (not when the modal loads it).
  useEffect(() => {
    if (hasUserChanges.current) writeExcludedIds(excludedIds);
  }, [excludedIds]);

  const updateExcluded = useCallback((update: (next: Set<number>) => void) => {
    hasUserChanges.current = true;
    setExcludedIds((current) => {
      const next = new Set(current);
      update(next);
      return next;
    });
  }, []);

  const toggleRow = useCallback(
    (id: number) =>
      updateExcluded((next) => {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      }),
    [updateExcluded],
  );

  const setVisibleSelected = (selected: boolean) =>
    updateExcluded((next) => {
      visibleRows.forEach((row) => (selected ? next.delete(row.id) : next.add(row.id)));
    });

  const handleDownload = async () => {
    if (isDownloading) return;
    if (selectedRows.length === 0) {
      toast.error('Отметьте хотя бы один товар');
      return;
    }
    setIsDownloading(true);
    try {
      const { downloadPriceListPdf } = await import('../../utils/print/priceListPdf');
      await downloadPriceListPdf({
        warehouseName,
        rows: selectedRows.map((row, index) => ({
          index: index + 1,
          name: row.name,
          pricePerUnit: row.pricePerUnit,
          unitsPerPackage: row.unitsPerPackage,
          pricePerPackage: row.pricePerPackage,
          ...(sort === 'category' ? { group: row.category } : {}),
        })),
      });
      toast.success(`Прайс-лист скачан: ${selectedRows.length} товаров`);
      onClose();
    } catch {
      toast.error('Не удалось сформировать прайс-лист');
    } finally {
      setIsDownloading(false);
    }
  };

  const excludedCount = rows.length - selectedRows.length;

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => !isDownloading && onClose()}
      title="Прайс-лист"
      subtitle={`Склад: ${warehouseName}. Снимите галочку с товаров, которые не нужны в прайсе.`}
      maxWidth="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isDownloading}>
            Отмена
          </Button>
          <Button
            variant="primary"
            onClick={handleDownload}
            isLoading={isDownloading}
            disabled={selectedRows.length === 0}
            icon={<Download size={16} />}
            aria-busy={isDownloading}
            className={clsx('active:scale-[0.98]', isDownloading && 'ring-2 ring-slate-400')}
          >
            {isDownloading ? 'Скачивание…' : `Скачать PDF (${selectedRows.length})`}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="flex items-center gap-2 text-xs font-semibold text-slate-600">
          <ArrowUpDown size={14} className="shrink-0 text-slate-400" aria-hidden="true" />
          <span className="shrink-0">Порядок:</span>
          <select
            value={sort}
            onChange={(event) => changeSort(event.target.value as PriceListSort)}
            disabled={isDownloading}
            className="app-control min-w-0 flex-1 py-2 text-sm"
          >
            {sortOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <SearchInput
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onClear={() => setSearch('')}
          placeholder="Найти товар в списке..."
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <p className="font-semibold text-slate-700">
            В прайсе: {selectedRows.length} из {rows.length}
            {excludedCount > 0 && <span className="ml-1 font-normal text-slate-500">(убрано {excludedCount})</span>}
          </p>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => setVisibleSelected(true)}
              disabled={visibleSelectedCount === visibleRows.length}
              className="rounded-full border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700 transition-all hover:bg-slate-50 active:scale-[0.97] disabled:opacity-40"
            >
              Выбрать все{normalizedSearch ? ' найденные' : ''}
            </button>
            <button
              type="button"
              onClick={() => setVisibleSelected(false)}
              disabled={visibleSelectedCount === 0}
              className="rounded-full border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700 transition-all hover:bg-slate-50 active:scale-[0.97] disabled:opacity-40"
            >
              Снять все{normalizedSearch ? ' найденные' : ''}
            </button>
          </div>
        </div>

        {visibleRows.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">Ничего не найдено</p>
        ) : (
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200/80">
            {visibleRows.map((row) => (
              <PriceListRowItem key={row.id} row={row} isIncluded={!excludedIds.has(row.id)} onToggle={toggleRow} showCategory={sort === 'category'} />
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}

// Memoised: toggling one product re-renders that row only, which keeps the list
// responsive on phones with a large catalog.
const PriceListRowItem = memo(function PriceListRowItem({
  row,
  isIncluded,
  onToggle,
  showCategory,
}: {
  row: PriceListProductRow;
  isIncluded: boolean;
  onToggle: (id: number) => void;
  showCategory: boolean;
}) {
  return (
    <li>
      <label
        className={clsx(
          'flex cursor-pointer items-center gap-3 px-3 py-2.5 transition-colors active:bg-slate-100',
          isIncluded ? 'bg-white hover:bg-slate-50' : 'bg-slate-50/80',
        )}
      >
        <input type="checkbox" checked={isIncluded} onChange={() => onToggle(row.id)} className="peer sr-only" />
        <span
          aria-hidden="true"
          className={clsx(
            'flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-slate-400',
            isIncluded ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 bg-white',
          )}
        >
          {isIncluded && <Check size={14} strokeWidth={3} />}
        </span>
        <span className={clsx('min-w-0 flex-1 text-sm', isIncluded ? 'text-slate-900' : 'text-slate-400 line-through')}>
          {row.name}
          {showCategory && <span className="block text-[11px] font-normal text-slate-400 no-underline">{row.category}</span>}
        </span>
        <span className={clsx('shrink-0 text-xs font-semibold', isIncluded ? 'text-slate-700' : 'text-slate-400')}>
          {isIncluded ? row.pricePerUnit : <EyeOff size={14} aria-label="Не войдёт в прайс" />}
        </span>
      </label>
    </li>
  );
});
