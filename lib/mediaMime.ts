/**
 * `value` as one lowercased `type/subtype`, or null when it is anything more.
 * A blob's content-type must be exactly this: browsers take the last valid
 * type after a comma, so "video/mp4;,text/html" renders as HTML.
 */
export function cleanMime(value: string): string | null {
  const mime = value.trim().toLowerCase();
  return /^[a-z]+\/[\w.+-]+$/.test(mime) ? mime : null;
}
