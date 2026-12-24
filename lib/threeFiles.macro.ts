// Runs at transpile/bundle time (imported `with { type: "macro" }`): inlines
// the Three.js files into the program, so the compiled binary, which has no
// node_modules, serves them too (spec #132, D7).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function threeFiles(): Record<string, string> {
  const root = dirname(dirname(Bun.resolveSync("three", import.meta.dir)));
  const read = (...parts: string[]) => readFileSync(join(root, ...parts), "utf8");
  const files: Record<string, string> = {
    "three.module.js": read("build", "three.module.js"),
    "three.core.js": read("build", "three.core.js"),
  };
  for (const name of new Bun.Glob("**/*.js").scanSync(join(root, "examples", "jsm"))) {
    files[`addons/${name}`] = read("examples", "jsm", name);
  }
  return files;
}
