import crypto from 'crypto';
import fs from 'fs';
import multer from 'multer';

// The type a client declares is only a hint: the stored extension comes from it, and the
// file's real content is checked after upload (verifyUploadedImage) before it is accepted.
const EXTENSION_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, 'uploads/');
  },
  // Never the client's own file name or extension: an "x.html" declared as an image must
  // not be stored, and later served, as a page.
  filename: (_req, file, cb) => {
    cb(null, `${Date.now()}-${crypto.randomUUID()}${EXTENSION_BY_MIME[file.mimetype.toLowerCase()] || '.jpg'}`);
  },
});

export const uploadImage = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max
  },
  fileFilter: (_req, file, cb) => {
    if (EXTENSION_BY_MIME[file.mimetype.toLowerCase()]) {
      cb(null, true);
    } else {
      cb(new Error('Недопустимый формат файла. Разрешены только изображения (JPEG, PNG, WEBP, GIF).'));
    }
  },
});

/** The image type a file's first bytes show, whatever it was called or declared as. */
export const detectImageType = async (filePath: string): Promise<'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null> => {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const bytes = header.subarray(0, bytesRead);
    const startsWith = (...values: number[]) => values.every((value, index) => bytes[index] === value);
    if (startsWith(0xff, 0xd8, 0xff)) return 'image/jpeg';
    if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
    if (startsWith(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12 && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
    return null;
  } finally {
    await handle.close();
  }
};

/**
 * Accepts an uploaded file only when its content is the image type it was declared as;
 * otherwise deletes it. Returns false for a rejected file.
 */
export const verifyUploadedImage = async (file: { path: string; mimetype: string }) => {
  const declared = file.mimetype.toLowerCase() === 'image/jpg' ? 'image/jpeg' : file.mimetype.toLowerCase();
  const detected = await detectImageType(file.path).catch(() => null);
  if (detected && detected === declared) return true;
  await fs.promises.unlink(file.path).catch(() => undefined);
  return false;
};
