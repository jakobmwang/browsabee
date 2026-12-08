// @ts-check
/**
 * The MIME type of image bytes, detected from their first bytes: a type the browser can display as an image, or null.
 * @param {ArrayBuffer} bytes
 */
export function imageType(bytes) {
  const b = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 512));
  const at = (/** @type {number} */ offset, /** @type {number[]} */ ...values) => values.every((value, i) => b[offset + i] === value);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x42, 0x4d)) return "image/bmp";
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(new TextDecoder().decode(b))) return "image/svg+xml";
  return null;
}
