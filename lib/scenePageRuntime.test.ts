// The scene page's gate, run against a fake page: no scene code may be imported
// unless the browser proves it enforces the network block.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const runtime = readFileSync(join(import.meta.dir, "scenePageRuntime.js"), "utf8").replaceAll("import(", "load_(");

async function boot(redirectLoads: boolean, targetLoads = true) {
  const imported: string[] = [];
  const sent: any[] = [];
  const window = { parent: { postMessage: (m: unknown) => sent.push(m) }, addEventListener() {} };
  const document = {
    querySelector: () => null,
    createElement: () => ({}),
    head: {
      appendChild(script: { src: string; onload(): void; onerror(): void }) {
        const loads = script.src.endsWith("/redirect") ? redirectLoads : targetLoads;
        queueMicrotask(() => (loads ? script.onload() : script.onerror()));
      },
    },
  };
  const load_ = async (url: string) => {
    imported.push(url);
    throw new Error("stop here");
  };
  new Function("window", "document", "location", "load_", "requestAnimationFrame", runtime)(
    window,
    document,
    { search: "?module=/scene/modules/s/a" },
    load_,
    () => {}
  );
  await Bun.sleep(5);
  return { imported, types: sent.map((m) => m.type) };
}

describe("scene page network gate", () => {
  it("loads the scene when the redirect is blocked", async () => {
    expect((await boot(false)).imported.length).toBeGreaterThan(0);
  });

  it("imports nothing and says unsupported when the redirect is followed", async () => {
    expect(await boot(true)).toEqual({ imported: [], types: ["unsupported"] });
  });

  it("imports nothing when the probe itself cannot load", async () => {
    expect(await boot(false, false)).toEqual({ imported: [], types: ["unsupported"] });
  });
});
