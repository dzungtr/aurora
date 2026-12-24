import { threeFiles } from "./threeFiles.macro.ts" with { type: "macro" };

const files = new Map(Object.entries(threeFiles()));

/**
 * The single lookup for a Three.js library file (spec #132, H2). `path` is
 * relative to the library root: "three.module.js", "three.core.js" or
 * "addons/<path under examples/jsm>". Null for anything else.
 */
export function threeLibraryFile(path: string): string | null {
  return files.get(path) ?? null;
}
