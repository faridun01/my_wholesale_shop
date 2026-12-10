import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { detectImageType, verifyUploadedImage } from './upload.middleware.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-check-'));
const write = (name: string, bytes: Buffer | string) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
const GIF = Buffer.from('GIF89a......');

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('uploaded images are checked by their content, not by what the client declared', () => {
  it('recognises the allowed image types by their first bytes', async () => {
    expect(await detectImageType(write('a', PNG))).toBe('image/png');
    expect(await detectImageType(write('b', JPEG))).toBe('image/jpeg');
    expect(await detectImageType(write('c', WEBP))).toBe('image/webp');
    expect(await detectImageType(write('d', GIF))).toBe('image/gif');
    expect(await detectImageType(write('e', '<html><script>alert(1)</script></html>'))).toBeNull();
  });

  it('keeps a real image and deletes a disguised or mismatched file', async () => {
    const real = write('real.png', PNG);
    expect(await verifyUploadedImage({ path: real, mimetype: 'image/png' })).toBe(true);
    expect(fs.existsSync(real)).toBe(true);

    const jpgAlias = write('alias.jpg', JPEG);
    expect(await verifyUploadedImage({ path: jpgAlias, mimetype: 'image/jpg' })).toBe(true);

    const disguised = write('page.png', '<html><script>alert(1)</script></html>');
    expect(await verifyUploadedImage({ path: disguised, mimetype: 'image/png' })).toBe(false);
    expect(fs.existsSync(disguised)).toBe(false);

    const mismatched = write('gif.jpg', GIF);
    expect(await verifyUploadedImage({ path: mismatched, mimetype: 'image/jpeg' })).toBe(false);
    expect(fs.existsSync(mismatched)).toBe(false);
  });
});
