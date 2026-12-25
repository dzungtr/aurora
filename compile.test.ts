// The compiled binary has no node_modules, so it must carry the pinned
// Three.js files itself (spec #132, D7). Builds it with the repo's compile
// script and runs it from an empty directory outside the repo.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "./package.json";

const THREE_ROOT = dirname(dirname(Bun.resolveSync("three", import.meta.dir)));
const OUTFILE = "--outfile aurora";

let dir: string;
let server: ReturnType<typeof Bun.spawn> | undefined;
let base: string;

async function run(cmd: string[]) {
  const proc = Bun.spawn(cmd, { cwd: import.meta.dir, stdout: "ignore", stderr: "pipe" });
  const stderr = await new Response(proc.stderr as any).text();
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(" ")} failed:\n${stderr}`);
}

async function listeningUrl(stdout: ReadableStream<Uint8Array>) {
  let output = "";
  for await (const chunk of stdout as any) {
    output += new TextDecoder().decode(chunk);
    const url = output.match(/aurora listening at (\S+)/)?.[1];
    if (url) return url;
  }
  throw new Error(`the binary exited before listening:\n${output}`);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "aurora-compiled-"));
  const binary = join(dir, "aurora");
  const [bun, ...args] = pkg.scripts.compile.split(" ");
  expect(pkg.scripts.compile).toContain(OUTFILE);
  await run([bun === "bun" ? process.execPath : bun!, ...args.join(" ").replace(OUTFILE, `--outfile ${binary}`).split(" ")]);
  // Bun 1.3.13 on macOS arm64 leaves a signature the kernel kills on launch.
  if (process.platform === "darwin") await run(["codesign", "--force", "-s", "-", binary]);
  server = Bun.spawn([binary, "--port", "0"], {
    cwd: dir,
    env: { HOME: dir, PATH: process.env.PATH! },
    stdout: "pipe",
    stderr: "ignore",
  });
  base = await listeningUrl(server.stdout as ReadableStream<Uint8Array>);
}, 120_000);

afterAll(async () => {
  server?.kill();
  await server?.exited;
  rmSync(dir, { recursive: true, force: true });
});

describe("compiled binary", () => {
  it.each([
    ["three.module.js", "build/three.module.js"],
    ["three.core.js", "build/three.core.js"],
    ["addons/postprocessing/UnrealBloomPass.js", "examples/jsm/postprocessing/UnrealBloomPass.js"],
  ])("serves %s from the pinned package", async (path, installed) => {
    const res = await fetch(`${base}/scene/lib/${path}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(await Bun.file(join(THREE_ROOT, installed)).text());
  });
});

describe("compiled binary UI", () => {
  // A browser has no `process`: one left in the bundle blanks the whole app.
  it("serves a bundle built for production", async () => {
    const html = await (await fetch(base)).text();
    const script = html.match(/src="([^"]+\.js)"/)![1]!;
    const bundle = await (await fetch(new URL(script, base))).text();
    expect(bundle.match(/process\.env\b.{0,4}NODE_ENV/)?.[0]).toBeUndefined();
  });
});
