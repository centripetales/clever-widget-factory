// @vitest-environment node
// (jsdom's File has no arrayBuffer)
import { describe, it, expect } from 'vitest';
import piexif from 'piexifjs';
import { reinjectExif } from '../exifReinject';

// The smallest byte stream piexif accepts as a JPEG
const BARE_JPEG = '\xff\xd8\xff\xda\x00\x02\xff\xd9';

const toFile = (binary: string) =>
  new File([Uint8Array.from(binary, (c) => c.charCodeAt(0))], 'photo.jpg', { type: 'image/jpeg' });

const toBinary = async (file: File) => String.fromCharCode(...new Uint8Array(await file.arrayBuffer()));

// A phone held upright: the pixels are stored on their side and Orientation says to rotate them
const sidewaysOriginal = () =>
  toFile(piexif.insert(piexif.dump({
    '0th': { [piexif.ImageIFD.Orientation]: 6 },
    Exif: { [piexif.ExifIFD.DateTimeOriginal]: '2026:12:17 12:37:00' },
  }), BARE_JPEG));

describe('reinjectExif', () => {
  it('marks the already-rotated copy upright and keeps the rest of the metadata', async () => {
    const result = await reinjectExif(sidewaysOriginal(), toFile(BARE_JPEG));
    const exif = piexif.load(await toBinary(result));
    expect(exif['0th'][piexif.ImageIFD.Orientation]).toBe(1);
    expect(exif.Exif[piexif.ExifIFD.DateTimeOriginal]).toBe('2026:12:17 12:37:00');
  });

  it('leaves the original alone when compression fell back to it', async () => {
    const original = sidewaysOriginal();
    expect(await reinjectExif(original, original)).toBe(original);
  });
});
