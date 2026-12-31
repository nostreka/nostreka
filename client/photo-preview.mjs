// SPDX-License-Identifier: MPL-2.0
// Cameras and phones keep a small picture at the start of a JPEG. Reading it takes a fraction of the photo.
export const headLength = 128 * 1024;

const ascii = (bytes, at, length) => String.fromCharCode(...bytes.subarray(at, at + length));

// The small picture out of the first bytes of a photo, turned like the photo, or nothing.
export function embeddedPreview(bytes) {
  try { return read(bytes); } catch (error) {
    if (error instanceof RangeError) return;
    throw error;
  }
}

function read(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0) !== 0xffd8) return;
  for (let at = 2; view.getUint8(at) === 0xff;) {
    const marker = view.getUint8(at + 1);
    if (marker === 0xda) return;
    if (marker === 0xe1 && ascii(bytes, at + 4, 6) === "Exif\0\0") return fromExif(bytes, view, at + 10);
    at += 2 + view.getUint16(at + 2);
  }
}

function fromExif(bytes, view, start) {
  const little = ascii(bytes, start, 2) === "II";
  const short = at => view.getUint16(start + at, little), long = at => view.getUint32(start + at, little);
  const directory = at => {
    const count = short(at), entry = tag => {
      for (let i = 0; i < count; i++) if (short(at + 2 + i * 12) === tag) return at + 2 + i * 12 + 8;
    };
    return { entry, next: long(at + 2 + count * 12) };
  };
  const photo = directory(long(4));
  if (!photo.next) return;
  const small = directory(photo.next), offset = small.entry(0x0201), length = small.entry(0x0202);
  if (offset === undefined || length === undefined) return;
  const from = start + long(offset), end = from + long(length);
  if (end > bytes.length || end - from < 4 || view.getUint16(from) !== 0xffd8) return;
  const picture = bytes.slice(from, end), turn = photo.entry(0x0112), orientation = turn === undefined ? 1 : short(turn);
  if (!(orientation > 1 && orientation < 9)) return picture;
  // The small picture does not say which way is up, so it gets the answer of the photo.
  const exif = [0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
  const turned = new Uint8Array(picture.length + exif.length);
  turned.set(picture.subarray(0, 2));
  turned.set(exif, 2);
  turned.set(picture.subarray(2), 2 + exif.length);
  return turned;
}
