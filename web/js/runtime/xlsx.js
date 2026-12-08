// @ts-check
/**
 * The sheet names of an Excel file (.xlsx), read from its workbook.xml without a library. An .xlsx file is a ZIP
 * archive, and the browser inflates its parts (DecompressionStream). The model receives the names with the file list,
 * because read_xlsx reads the first sheet unless the call names another.
 */

/** @param {ArrayBuffer} buffer @returns {Promise<string[]>} the names in the workbook's order ([] if not readable) */
export async function sheetNames(buffer) {
  try {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    // Find the end-of-central-directory signature within the last 64 KiB (a comment may follow the record).
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) return [];
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    for (let n = 0; n < count && at + 46 <= bytes.length; n++) {
      if (view.getUint32(at, true) !== 0x02014b50) return [];
      const method = view.getUint16(at + 10, true);
      const size = view.getUint32(at + 20, true);
      const nameLength = view.getUint16(at + 28, true);
      const extra = view.getUint16(at + 30, true);
      const comment = view.getUint16(at + 32, true);
      const local = view.getUint32(at + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
      if (name === "xl/workbook.xml") {
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const raw = bytes.slice(start, start + size);
        const xml = method === 0 ? new TextDecoder().decode(raw) : method === 8 ? await inflate(raw) : "";
        return [...xml.matchAll(/<(?:\w+:)?sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => unescape(m[1]));
      }
      at += 46 + nameLength + extra + comment;
    }
  } catch { /* not a readable workbook; no names */ }
  return [];
}

/** @param {Uint8Array} raw @returns {Promise<string>} */
async function inflate(raw) {
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).text();
}

/** @param {string} text */
function unescape(text) {
  return text.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
