import type { ReactNode } from 'react';
import { clsx } from 'clsx';
import { Check, FileDown } from 'lucide-react';
import { Modal } from '../UI';
import StatementActionButtons, { type StatementAction } from './StatementActionButtons';

type SortOption<T extends string> = { value: T; label: string };

type StatementExportDialogProps<T extends string> = {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  /** What the act will contain, e.g. "Должники: 12 · Склад: Центральный". */
  summary: ReactNode;
  sortOptions: ReadonlyArray<SortOption<T>>;
  sortValue: T;
  onSortChange: (value: T) => void;
  busy: StatementAction | null;
  onDownload: () => void;
  onPrint?: () => void;
  disabled?: boolean;
};

/**
 * Choose the order first, then download (or print on a computer). The act is produced in
 * exactly the order picked here.
 */
export default function StatementExportDialog<T extends string>({
  isOpen,
  onClose,
  title,
  summary,
  sortOptions,
  sortValue,
  onSortChange,
  busy,
  onDownload,
  onPrint,
  disabled = false,
}: StatementExportDialogProps<T>) {
  return (
    <Modal
      isOpen={isOpen}
      onClose={() => busy === null && onClose()}
      title={title}
      maxWidth="md"
      footer={
        <StatementActionButtons
          busy={busy}
          onDownload={onDownload}
          onPrint={onPrint}
          disabled={disabled}
          className="w-full sm:w-auto [&>button]:flex-1 sm:[&>button]:flex-none"
        />
      }
    >
      <div className="space-y-4">
        <div className="rounded-xl bg-slate-50 px-3 py-2.5 text-xs text-slate-600">{summary}</div>

        <fieldset>
          <legend className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Порядок в акте</legend>
          <div className="grid gap-1.5" role="radiogroup">
            {sortOptions.map((option) => {
              const selected = option.value === sortValue;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy !== null}
                  onClick={() => onSortChange(option.value)}
                  className={clsx(
                    'flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-left text-sm font-medium transition-all active:scale-[0.99] disabled:opacity-60',
                    selected
                      ? 'border-slate-900 bg-slate-900 text-white shadow-xs'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50',
                  )}
                >
                  <span>{option.label}</span>
                  {selected && <Check size={16} aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </fieldset>
      </div>
    </Modal>
  );
}

/** Opens the dialog; looks pressed while it is open. */
export function StatementExportTrigger({
  onClick,
  isActive,
  disabled = false,
  label = 'Акт сверки',
  compact = false,
}: {
  onClick: () => void;
  isActive: boolean;
  disabled?: boolean;
  label?: string;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-haspopup="dialog"
      aria-expanded={isActive}
      className={clsx(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full text-xs font-semibold shadow-xs transition-all active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50',
        compact ? 'min-h-8 px-3 py-1.5' : 'min-h-10 px-4 py-2.5',
        isActive ? 'bg-slate-700 text-white ring-2 ring-slate-400' : 'bg-slate-900 text-white hover:bg-slate-800',
      )}
    >
      <FileDown size={14} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}
