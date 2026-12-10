import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { formatMoney, toLocalDateKey } from '../format';
import { addMoney } from '../financial';
import {
  STATEMENT_EPSILON,
  formatStatementDate,
  getStatementCustomerDetail,
  toFileNamePart,
  type StatementCustomer,
} from '../customerStatement';
import { PDF_FONT_NAME, ensurePdfFont } from './pdfFont';

type ReconciliationPdfOptions = {
  customers: StatementCustomer[];
  /** Summary table of all customers (Продано / Оплачено / Долг / Дата / Подпись). */
  includeOverview?: boolean;
  /** A sheet per customer with every invoice line. */
  includeCustomerDetails?: boolean;
  /** Shown under the title, e.g. "Должники" or "Склад: Центральный". */
  subtitle?: string;
  fileName?: string;
  generatedAt?: Date;
};

const MARGIN = 10;
const BLACK: [number, number, number] = [0, 0, 0];

const tableStyles = {
  font: PDF_FONT_NAME,
  fontSize: 7.5,
  lineColor: BLACK,
  lineWidth: 0.1,
  textColor: BLACK,
  cellPadding: { top: 1.1, right: 1.3, bottom: 1.1, left: 1.3 },
  valign: 'middle' as const,
  overflow: 'linebreak' as const,
};

const headStyles = {
  font: PDF_FONT_NAME,
  fontStyle: 'bold' as const,
  fillColor: [230, 230, 230] as [number, number, number],
  textColor: BLACK,
  halign: 'center' as const,
};

const totalRowStyles = { fontStyle: 'bold' as const, fillColor: [245, 245, 245] as [number, number, number] };

const lastTableY = (doc: jsPDF) => (doc as any).lastAutoTable?.finalY ?? 30;

const drawTitle = (doc: jsPDF, title: string, lines: string[]) => {
  const pageWidth = doc.internal.pageSize.getWidth();
  doc.setTextColor(...BLACK);
  doc.setFont(PDF_FONT_NAME, 'bold');
  doc.setFontSize(13);
  doc.text(title, MARGIN, 15);
  doc.setFont(PDF_FONT_NAME, 'normal');
  doc.setFontSize(8);
  lines.forEach((line, index) => doc.text(line, MARGIN, 21 + index * 4.2));
  const lineY = 21 + lines.length * 4.2;
  doc.setDrawColor(...BLACK);
  doc.setLineWidth(0.2);
  doc.line(MARGIN, lineY, pageWidth - MARGIN, lineY);
  return lineY + 4;
};

const drawOverview = (doc: jsPDF, customers: StatementCustomer[], headerLines: string[]) => {
  const startY = drawTitle(doc, 'Акт сверки взаиморасчётов', headerLines);
  const totals = {
    amount: addMoney(...customers.map((customer) => customer.purchasedTotal)),
    paid: addMoney(...customers.map((customer) => customer.paidTotal)),
    balance: addMoney(...customers.map((customer) => customer.debtTotal)),
  };

  autoTable(doc, {
    startY,
    margin: { left: MARGIN, right: MARGIN, bottom: 12 },
    head: [['№', 'Клиент', 'Телефон', 'Продано', 'Оплачено', 'Долг', 'Дата', 'Подпись']],
    body: [
      ...customers.map((customer, index) => [
        String(index + 1),
        customer.name,
        customer.phone || '—',
        formatMoney(customer.purchasedTotal),
        formatMoney(customer.paidTotal),
        formatMoney(customer.debtTotal),
        '',
        '',
      ]),
      [{ content: 'Итого', colSpan: 3, styles: totalRowStyles }, ...[totals.amount, totals.paid, totals.balance].map((value) => ({ content: formatMoney(value), styles: totalRowStyles })), { content: '', styles: totalRowStyles }, { content: '', styles: totalRowStyles }],
    ],
    theme: 'grid',
    styles: tableStyles,
    headStyles,
    columnStyles: {
      0: { cellWidth: 9, halign: 'center' },
      2: { cellWidth: 29 },
      3: { cellWidth: 21, halign: 'right' },
      4: { cellWidth: 21, halign: 'right' },
      5: { cellWidth: 21, halign: 'right' },
      6: { cellWidth: 17, minCellHeight: 7 },
      7: { cellWidth: 22 },
    },
    rowPageBreak: 'avoid',
  });
};

const drawCustomerSheet = (doc: jsPDF, customer: StatementCustomer, generatedAtLabel: string) => {
  const { rows, totals } = getStatementCustomerDetail(customer);
  const headerLines = [
    `Клиент: ${customer.name}${customer.phone ? `   Тел.: ${customer.phone}` : ''}`,
    ...(customer.periodLabel ? [`Период: ${customer.periodLabel}`] : []),
    ...(customer.scopeLabel ? [`Накладные: ${customer.scopeLabel}`] : []),
    `Дата формирования: ${generatedAtLabel}`,
  ];
  const startY = drawTitle(doc, 'Акт сверки', headerLines);

  const summary = [
    `Купил: ${formatMoney(totals.amount)}`,
    `Оплатил: ${formatMoney(totals.paid)}`,
    `Осталось оплатить: ${formatMoney(totals.balance)}`,
  ];
  doc.setFont(PDF_FONT_NAME, 'bold');
  doc.setFontSize(9);
  doc.text(summary.join('     '), MARGIN, startY + 1);
  let tableStartY = startY + 5;
  const showCurrentDebt =
    customer.currentDebt !== undefined && Math.abs(Number(customer.currentDebt) - totals.balance) > STATEMENT_EPSILON;
  if (showCurrentDebt) {
    doc.setFont(PDF_FONT_NAME, 'normal');
    doc.setFontSize(8);
    doc.text(`Общий долг на сегодня (все накладные): ${formatMoney(customer.currentDebt)}`, MARGIN, startY + 5.5);
    tableStartY += 4.5;
  }

  autoTable(doc, {
    startY: tableStartY,
    margin: { left: MARGIN, right: MARGIN, bottom: 12 },
    head: [['№', 'Дата', 'Документ', 'Склад', 'Сумма', 'Оплачено', 'Возврат', 'Остаток']],
    body: [
      ...(rows.length
        ? rows.map((row, index) => [
            String(index + 1),
            formatStatementDate(row.createdAt),
            row.document,
            row.warehouseName,
            formatMoney(row.amount),
            formatMoney(row.paid),
            formatMoney(row.returned),
            formatMoney(row.balance),
          ])
        : [[{ content: 'Накладных нет', colSpan: 8 }]]),
      [
        { content: 'Итого', colSpan: 4, styles: totalRowStyles },
        ...[totals.amount, totals.paid, totals.returned, totals.balance].map((value) => ({ content: formatMoney(value), styles: totalRowStyles })),
      ],
    ],
    theme: 'grid',
    styles: tableStyles,
    headStyles,
    columnStyles: {
      0: { cellWidth: 9, halign: 'center' },
      1: { cellWidth: 19 },
      3: { cellWidth: 28 },
      4: { cellWidth: 22, halign: 'right' },
      5: { cellWidth: 22, halign: 'right' },
      6: { cellWidth: 20, halign: 'right' },
      7: { cellWidth: 22, halign: 'right' },
    },
    rowPageBreak: 'avoid',
  });

  const pageHeight = doc.internal.pageSize.getHeight();
  const pageWidth = doc.internal.pageSize.getWidth();
  let y = lastTableY(doc) + 4;
  doc.setFont(PDF_FONT_NAME, 'normal');
  doc.setFontSize(7);
  doc.text('Сумма накладной указана с учётом возвратов: Сумма − Оплачено = Остаток.', MARGIN, y);

  // Signatures: kept together on one page.
  if (y + 30 > pageHeight - 12) {
    doc.addPage();
    y = 15;
  } else {
    y += 10;
  }
  const columnWidth = (pageWidth - MARGIN * 2 - 10) / 2;
  const signatureLines = (x: number, labels: string[], values: string[] = []) => {
    labels.forEach((label, index) => {
      const lineY = y + index * 8;
      doc.setFontSize(8.5);
      doc.text(label, x, lineY);
      doc.line(x + 30, lineY + 0.8, x + columnWidth, lineY + 0.8);
      if (values[index]) doc.text(values[index], x + 31, lineY);
    });
  };
  doc.setLineWidth(0.15);
  signatureLines(MARGIN, ['Дата', 'Агент', 'Подпись агента']);
  signatureLines(MARGIN + columnWidth + 10, ['Дата', 'Клиент', 'Подпись клиента'], ['', customer.name.slice(0, 40)]);
};

const drawPageFooters = (doc: jsPDF) => {
  const pageCount = doc.getNumberOfPages();
  const pageHeight = doc.internal.pageSize.getHeight();
  const pageWidth = doc.internal.pageSize.getWidth();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setFont(PDF_FONT_NAME, 'normal');
    doc.setFontSize(6.5);
    doc.setTextColor(...BLACK);
    doc.text(`Стр. ${page} из ${pageCount}`, pageWidth - MARGIN, pageHeight - 5, { align: 'right' });
  }
};

/** Builds the statement as a real PDF file and saves it (phones save it to Downloads/Files). */
export async function downloadReconciliationPdf({
  customers,
  includeOverview = true,
  includeCustomerDetails = true,
  subtitle,
  fileName,
  generatedAt = new Date(),
}: ReconciliationPdfOptions) {
  if (!customers.length) throw new Error('Нет данных для акта сверки');

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
  await ensurePdfFont(doc);

  const generatedAtLabel = generatedAt.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  let isFirstPage = true;
  const nextPage = () => {
    if (!isFirstPage) doc.addPage();
    isFirstPage = false;
  };

  if (includeOverview) {
    nextPage();
    drawOverview(doc, customers, [
      ...(subtitle ? [subtitle] : []),
      `Дата формирования: ${generatedAtLabel}`,
      `Клиентов: ${customers.length}`,
    ]);
  }

  if (includeCustomerDetails) {
    customers.forEach((customer) => {
      nextPage();
      drawCustomerSheet(doc, customer, generatedAtLabel);
    });
  }

  drawPageFooters(doc);

  const dateKey = toLocalDateKey(generatedAt);
  const name =
    fileName ||
    (customers.length === 1 && !includeOverview
      ? `Акт_сверки_${toFileNamePart(customers[0].name)}_${dateKey}`
      : `Акт_сверки_${dateKey}`);
  doc.save(`${name}.pdf`);
}
