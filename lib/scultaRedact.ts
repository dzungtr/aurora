/**
 * Sculta's errors quote the source, in places such as a "fix:" hint that repeats
 * a whole line. For a file aurora read itself (a path or url), that would hand
 * its contents to a caller who may not be able to read it, so nothing of
 * Sculta's text is passed on: only the line number and a phrase written here.
 */
import type { ScultaFailure } from "./scultaBuilder";

const KINDS = [
  "unknown identifier",
  "unknown function",
  "unknown pipeline op",
  "unknown keyword argument",
  "unknown part",
  "unknown unit",
  "unexpected character",
  "unexpected string",
  "unexpected identifier",
  "unexpected",
  "expected",
  "filesystem import disabled",
  "cannot export empty scene",
  "invariant violation",
  "out of range",
];

export function withoutSourceText({ message, fromSculta }: ScultaFailure): string {
  if (!fromSculta) return message; // aurora's own words, which quote nothing
  const line = /^line \d+: /.exec(message)?.[0] ?? "";
  // The kind stated first: anything later may be text from the source.
  let kind = "the build failed";
  let at = Infinity;
  for (const candidate of KINDS) {
    const index = message.indexOf(candidate);
    if (index >= 0 && index < at) [kind, at] = [candidate, index];
  }
  return `${line}${kind}. (The rest of Sculta's message is left out for a path or url source, since it can quote the file; send the source to an upload link to see all of it.)`;
}
