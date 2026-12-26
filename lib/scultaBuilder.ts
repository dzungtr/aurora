/**
 * Sculta builder (spec #149, D10, D11): source in, .glb out. Each build runs in
 * its own process, which is killed after the time limit, and one runs at a time.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { SCULTA_BUILD_ARG } from "./scultaProcess";

export const SCULTA_SOURCE_CAP = 256 * 1024;
export const SCULTA_BUILD_LIMIT_MS = 10_000;
/** Resident memory of a build process. WebAssembly alone would allow 4 GiB. */
export const SCULTA_MEMORY_CAP = 1024 ** 3;
/** Recorded with each model. package.json pins it exactly. */
export const SCULTA_VERSION: string = pkg.dependencies["sculta-3d"];

/** `fromSculta` marks a message of Sculta's own, which can quote the source. */
export type ScultaFailure = { ok: false; message: string; fromSculta?: boolean };
export type ScultaBuild = { ok: true; glb: Uint8Array; version: string } | ScultaFailure;

// A compiled binary is its own entry point; from source Bun has to be given it.
const COMMAND = import.meta.url.includes("/$bunfs/")
  ? [process.execPath, SCULTA_BUILD_ARG]
  : [process.execPath, join(import.meta.dir, "..", "cli.ts"), SCULTA_BUILD_ARG];

let queue: Promise<unknown> = Promise.resolve();

export interface BuildLimits {
  /** Counted from the build's start, so waiting for an earlier build is not part of it. */
  limitMs?: number;
  /** The most the .glb may hold. */
  sizeCap?: number;
  /** Enforced on Linux only. */
  memoryCap?: number;
}

/** Precondition: `source` is at most SCULTA_SOURCE_CAP. */
export function buildSculta(source: string, limits: BuildLimits = {}): Promise<ScultaBuild> {
  const build = queue.then(() => runBuild(source, limits));
  queue = build.catch(() => {});
  return build;
}

/** Resident bytes of a process, or 0 where /proc does not say. */
function residentBytes(pid: number): number {
  try {
    return Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) * 1024;
  } catch {
    return 0; // not Linux, or the process is gone
  }
}

async function runBuild(
  source: string,
  { limitMs = SCULTA_BUILD_LIMIT_MS, sizeCap = Infinity, memoryCap = SCULTA_MEMORY_CAP }: BuildLimits
): Promise<ScultaBuild> {
  const answer = Promise.withResolvers<ScultaBuild>();
  const fail = (message: string) => answer.resolve({ ok: false, message });
  const child = Bun.spawn(COMMAND, {
    // Bun loads the .env of the working directory, whatever `env` says.
    cwd: "/",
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
  const watch = setInterval(() => {
    if (residentBytes(child.pid) > memoryCap) {
      fail(`The Sculta build took more than ${memoryCap / 1048576} MiB of memory and was stopped. Simplify the model.`);
    }
  }, 50);
  void child.exited.then(() => fail("The Sculta build stopped unexpectedly. Simplify the model."));
  try {
    child.send({ source, sizeCap });
    return await answer.promise;
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    child.kill("SIGKILL");
    await child.exited;
  }
}
