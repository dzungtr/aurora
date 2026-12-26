/**
 * Sculta builder (spec #149, D10, D11): source in, .glb out. Each build runs in
 * its own process, which is killed after the time limit, and one runs at a time.
 */
import { join } from "node:path";
import pkg from "../package.json";
import { SCULTA_BUILD_ARG } from "./scultaProcess";

export const SCULTA_SOURCE_CAP = 256 * 1024;
export const SCULTA_BUILD_LIMIT_MS = 10_000;
/** Recorded with each model. package.json pins it exactly. */
export const SCULTA_VERSION: string = pkg.dependencies["sculta-3d"];

export type ScultaBuild = { ok: true; glb: Uint8Array; version: string } | { ok: false; message: string };

// A compiled binary is its own entry point; from source Bun has to be given it.
const COMMAND = import.meta.url.includes("/$bunfs/")
  ? [process.execPath, SCULTA_BUILD_ARG]
  : [process.execPath, join(import.meta.dir, "..", "cli.ts"), SCULTA_BUILD_ARG];

let queue: Promise<unknown> = Promise.resolve();

/** Precondition: `source` is at most SCULTA_SOURCE_CAP. Settles within the limit, counted from the build's start. */
export function buildSculta(source: string, limitMs: number = SCULTA_BUILD_LIMIT_MS): Promise<ScultaBuild> {
  const build = queue.then(() => runBuild(source, limitMs));
  queue = build.catch(() => {});
  return build;
}

async function runBuild(source: string, limitMs: number): Promise<ScultaBuild> {
  const answer = Promise.withResolvers<ScultaBuild>();
  const fail = (message: string) => answer.resolve({ ok: false, message });
  const child = Bun.spawn(COMMAND, {
    // Nothing of aurora's environment, which holds its API keys.
    env: { NODE_ENV: "production" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    serialization: "advanced",
    ipc: (reply) => answer.resolve(reply.ok ? { ...reply, version: SCULTA_VERSION } : reply),
  });
  const timer = setTimeout(
    () => fail(`The Sculta build ran longer than ${limitMs / 1000} seconds and was stopped. Simplify the model.`),
    limitMs
  );
  void child.exited.then(() => fail("The Sculta build stopped unexpectedly. Simplify the model."));
  try {
    child.send(source);
    return await answer.promise;
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await child.exited;
  }
}
