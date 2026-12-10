// Formatting shared by the PDF exports (price list, stock report, reports).

/** "10.12.2026, 21:50" for a document header. */
export const formatDateTime = (value: Date) =>
  value.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

/** A Latin, file-name-safe slug (e.g. of a warehouse name). */
export const buildSafeFilePart = (value: string) =>
  String(value || 'vse-sklady')
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]+/gi, '') || 'vse-sklady';
