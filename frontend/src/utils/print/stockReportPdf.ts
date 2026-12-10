import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { PDF_FONT_NAME, ensurePdfFont } from './pdfFont';
import { buildSafeFilePart, formatDateTime } from './pdfCommon';

type StockReportRow = {
  index: number;
  name: string;
  stock: string;
};

type StockReportOptions = {
  warehouseName: string;
  generatedAt?: Date;
  rows: StockReportRow[];
};

const PDF_TEXT = {
  title: 'ОТЧЕТ ПО ОСТАТКАМ ТОВАРОВ',
  number: '№',
  item: 'Товары',
  stock: 'Остаток',
  warehouse: 'Склад',
  generatedAt: 'Дата',
  positions: 'Позиций',
  shortTitle: 'Остатки товаров',
  page: 'Стр.',
  total: 'Итого позиций',
} as const;

const formatDateForFile = (value: Date) => value.toISOString().slice(0, 10);

export async function downloadStockReportPdf({
  warehouseName,
  generatedAt = new Date(),
  rows,
}: StockReportOptions) {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  await ensurePdfFont(doc);

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;
  const fileDate = formatDateForFile(generatedAt);
  const safeWarehouse = buildSafeFilePart(warehouseName);
  const generatedAtLabel = formatDateTime(generatedAt);

  doc.setTextColor(0, 0, 0);
  doc.setFont(PDF_FONT_NAME, 'bold');
  doc.setFontSize(13);
  doc.text(PDF_TEXT.title, pageWidth / 2, 14, { align: 'center' });

  doc.setFont(PDF_FONT_NAME, 'normal');
  doc.setFontSize(7.4);
  doc.text(`${PDF_TEXT.warehouse}: ${warehouseName}`, margin, 21);
  doc.text(`${PDF_TEXT.generatedAt}: ${generatedAtLabel}`, margin, 25.2);
  doc.text(`${PDF_TEXT.positions}: ${rows.length}`, pageWidth - margin, 25.2, { align: 'right' });

  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(0.18);
  doc.line(margin, 29, pageWidth - margin, 29);

  autoTable(doc, {
    startY: 33,
    margin: { left: margin, right: margin, bottom: 10 },
    head: [[PDF_TEXT.number, PDF_TEXT.item, PDF_TEXT.stock]],
    body: rows.map((row) => [String(row.index), row.name, row.stock]),
    theme: 'grid',
    styles: {
      font: PDF_FONT_NAME,
      fontSize: 6.8,
      lineColor: [0, 0, 0],
      lineWidth: 0.08,
      cellPadding: { top: 1, right: 1.2, bottom: 1, left: 1.2 },
      textColor: [0, 0, 0],
      valign: 'middle',
      overflow: 'linebreak',
    },
    headStyles: {
      font: PDF_FONT_NAME,
      fillColor: [230, 230, 230],
      textColor: [0, 0, 0],
      fontStyle: 'bold',
      fontSize: 6.9,
      halign: 'center',
      cellPadding: { top: 1.1, right: 1.2, bottom: 1.1, left: 1.2 },
    },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 138 },
      2: { cellWidth: 42, halign: 'center' },
    },
    didDrawPage: () => {
      const pageNumber = doc.getNumberOfPages();

      doc.setDrawColor(0, 0, 0);
      doc.setLineWidth(0.08);
      doc.line(margin, pageHeight - 8, pageWidth - margin, pageHeight - 8);
      doc.setTextColor(0, 0, 0);
      doc.setFont(PDF_FONT_NAME, 'normal');
      doc.setFontSize(6);
      doc.text(`${PDF_TEXT.shortTitle} - ${warehouseName}`, margin, pageHeight - 4);
      doc.text(`${PDF_TEXT.page} ${pageNumber}`, pageWidth - margin, pageHeight - 4, { align: 'right' });
    },
  });

  const finalY = (doc as any).lastAutoTable?.finalY;
  if (typeof finalY === 'number' && finalY < pageHeight - 22) {
    doc.setFont(PDF_FONT_NAME, 'bold');
    doc.setFontSize(7);
    doc.text(`${PDF_TEXT.total}: ${rows.length}`, margin, finalY + 6);
  }

  doc.save(`ostatki_${safeWarehouse}_${fileDate}.pdf`);
}
