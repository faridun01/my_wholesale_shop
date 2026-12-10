import type jsPDF from 'jspdf';

/** A Unicode font for jsPDF: the built-in fonts have no Cyrillic. */
export const PDF_FONT_NAME = 'ArialUnicode';
const PDF_FONT_FILE = 'arial.ttf';
const PDF_FONT_URL = '/fonts/arial.ttf';

let fontBase64Promise: Promise<string> | null = null;

const arrayBufferToBase64 = (buffer: ArrayBuffer) => {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
};

const loadPdfFontBase64 = () => {
  if (!fontBase64Promise) {
    fontBase64Promise = fetch(PDF_FONT_URL)
      .then(async (response) => {
        if (!response.ok) throw new Error('Не удалось загрузить PDF-шрифт');
        return arrayBufferToBase64(await response.arrayBuffer());
      })
      .catch((error) => {
        // A failed download is retried on the next export instead of failing forever.
        fontBase64Promise = null;
        throw error;
      });
  }
  return fontBase64Promise;
};

export const ensurePdfFont = async (doc: jsPDF) => {
  if (doc.getFontList()[PDF_FONT_NAME]) return;
  const base64Font = await loadPdfFontBase64();
  doc.addFileToVFS(PDF_FONT_FILE, base64Font);
  doc.addFont(PDF_FONT_FILE, PDF_FONT_NAME, 'normal');
  doc.addFont(PDF_FONT_FILE, PDF_FONT_NAME, 'bold');
};
