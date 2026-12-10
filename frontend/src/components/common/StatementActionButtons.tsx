import { clsx } from 'clsx';
import { Download, Loader2, Printer } from 'lucide-react';

export type StatementAction = 'print' | 'download';

type StatementActionButtonsProps = {
  /** Which action is running; both buttons are locked while one runs. */
  busy: StatementAction | null;
  onDownload: () => void;
  /** Printing is a desktop action: the print button is not shown below the lg breakpoint. */
  onPrint?: () => void;
  disabled?: boolean;
  downloadLabel?: string;
  printLabel?: string;
  /** 'icon' keeps only the icon below the sm breakpoint (tight mobile headers). */
  variant?: 'default' | 'compact' | 'icon';
  className?: string;
};

const baseClass =
  'inline-flex items-center justify-center gap-1.5 rounded-full text-xs font-semibold shadow-xs transition-all active:scale-[0.97] disabled:cursor-not-allowed';

/**
 * "Скачать PDF" everywhere, "Печать" on a computer only. A pressed button shows a spinner
 * and its running label until the file is ready, and cannot be pressed twice.
 */
export default function StatementActionButtons({
  busy,
  onDownload,
  onPrint,
  disabled = false,
  downloadLabel = 'Скачать PDF',
  printLabel = 'Печать',
  variant = 'default',
  className,
}: StatementActionButtonsProps) {
  const isBusy = busy !== null;
  const sizeClass = variant === 'default' ? 'px-4 py-2.5 min-h-10' : 'px-3 py-1.5 min-h-8';
  const hideTextOnMobile = variant === 'icon';

  const renderLabel = (action: StatementAction, label: string) => {
    const running = busy === action;
    const Icon = running ? Loader2 : action === 'print' ? Printer : Download;
    return (
      <>
        <Icon size={14} className={clsx('shrink-0', running && 'animate-spin')} aria-hidden="true" />
        <span className={clsx(hideTextOnMobile && 'sr-only sm:not-sr-only')}>
          {running ? (action === 'print' ? 'Подготовка…' : 'Скачивание…') : label}
        </span>
      </>
    );
  };

  return (
    <div className={clsx('flex items-center gap-2', className)}>
      {onPrint && (
        <button
          type="button"
          onClick={onPrint}
          disabled={disabled || isBusy}
          aria-busy={busy === 'print'}
          title={printLabel}
          className={clsx(
            baseClass,
            sizeClass,
            'hidden lg:inline-flex border border-slate-200/80 bg-white text-slate-700 hover:bg-slate-50',
            busy === 'print' ? 'ring-2 ring-slate-300 bg-slate-100' : 'disabled:opacity-50',
          )}
        >
          {renderLabel('print', printLabel)}
        </button>
      )}
      <button
        type="button"
        onClick={onDownload}
        disabled={disabled || isBusy}
        aria-busy={busy === 'download'}
        title={downloadLabel}
        className={clsx(
          baseClass,
          sizeClass,
          'bg-slate-900 text-white hover:bg-slate-800',
          busy === 'download' ? 'ring-2 ring-slate-400 bg-slate-700' : 'disabled:opacity-50',
        )}
      >
        {renderLabel('download', downloadLabel)}
      </button>
    </div>
  );
}
