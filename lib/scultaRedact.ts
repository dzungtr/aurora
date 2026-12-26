/**
 * Sculta's errors quote the source. For a file aurora read itself (a path or
 * url), that would hand its contents to a caller who may not be able to read it,
 * so the quoted parts are masked. Pure, and linear in the message.
 */
export function withoutSourceText(message: string): string {
  // First quote to last, so that a quote inside the quoted text ends nothing.
  const quotes = [message.indexOf("'"), message.indexOf('"')].filter((i) => i >= 0);
  const first = quotes.length > 0 ? Math.min(...quotes) : -1;
  const last = Math.max(message.lastIndexOf("'"), message.lastIndexOf('"'));
  let out = first < 0 ? message : `${message.slice(0, first)}'…'${last > first ? message.slice(last + 1) : ""}`;
  // An unknown function's name is also printed unquoted, before "():".
  if (out.includes("unknown ")) out = out.replace(/^(line \d+: (?:\| )?)[A-Za-z_]\w*\(\)/, "$1…()");
  const parts = out.indexOf("existing parts: ");
  if (parts >= 0) out = `${out.slice(0, parts)}existing parts: …)`;
  return `${out} (Text copied from the source is left out for a path or url source; send it to an upload link to see Sculta's full message.)`;
}
