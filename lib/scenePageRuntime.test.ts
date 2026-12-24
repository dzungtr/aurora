// The scene page's gate, run against a fake page: no scene code may be imported
// unless the browser proves it enforces the network block.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error three ships no types
import * as THREE from "three";
import { orbit } from "../src/preview/sceneOrbit";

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

/** The page running a real Three.js scene, with only the GPU renderer faked. */
async function run(build: () => { camera: any; update?(t: number): void }) {
  const sent: any[] = [];
  const listeners: Record<string, (event: unknown) => void> = {};
  const parent = { postMessage: (m: unknown) => sent.push(m) };
  const window = {
    parent,
    innerWidth: 800,
    innerHeight: 400,
    addEventListener: (type: string, listener: (event: unknown) => void) => void (listeners[type] = listener),
  };
  const document = {
    querySelector: () => null,
    createElement: () => ({}),
    body: { appendChild() {} },
    head: {
      appendChild(script: { src: string; onload(): void; onerror(): void }) {
        queueMicrotask(() => (script.src.endsWith("/redirect") ? script.onerror() : script.onload()));
      },
    },
  };
  const scene = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  box.position.set(1, 0, 0);
  scene.add(box);
  /** The camera as each frame was drawn. */
  const drawn: { position: number[]; quaternion: number[]; zoom: number }[] = [];
  class Renderer {
    debug = {};
    setPixelRatio() {}
    setSize() {}
    render(_: unknown, camera: any) {
      const position = camera.getWorldPosition(new THREE.Vector3()).toArray();
      const quaternion = camera.getWorldQuaternion(new THREE.Quaternion()).toArray();
      drawn.push({ position, quaternion, zoom: camera.zoom });
    }
  }
  const handle = build();
  const load_ = async (url: string) =>
    url === "three" ? { ...THREE, WebGLRenderer: Renderer } : { default: () => ({ scene, ...handle }) };
  new Function("window", "document", "location", "load_", "requestAnimationFrame", runtime)(
    Object.assign(window, { devicePixelRatio: 1 }),
    document,
    { search: "?module=/scene/modules/s/a" },
    load_,
    (callback: () => void) => queueMicrotask(callback)
  );
  await Bun.sleep(5);
  const post = async (message: object) => {
    listeners.message!({ source: parent, data: { aurora: "scene", ...message } });
    await Bun.sleep(5);
  };
  const views = () => sent.filter((m) => m.type === "drawn").map((m) => m.view);
  return { post, views, drawn, handle };
}

const rounded = (values: number[]) => values.map((v) => Math.round(v * 1000) / 1000 + 0);

describe("scene page camera", () => {
  it("reports the scene camera with a pivot on its view ray, abreast of the scene's centre", async () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 0, 10);
    const page = await run(() => ({ camera }));
    await page.post({ type: "time", t: 0 });
    const [view] = page.views();
    expect(rounded(view.position)).toEqual([0, 0, 10]);
    expect(rounded(view.target)).toEqual([0, 0, 0]);
    expect(view.up).toEqual([0, 1, 0]);
    expect(view.orthographic).toBe(false);
  });

  it("draws from the override while the animation moves the scene camera, then hands it back", async () => {
    const camera = new THREE.PerspectiveCamera();
    const page = await run(() => ({ camera, update: (t) => camera.position.set(t, 0, 10) }));
    await page.post({ type: "camera", camera: { position: [0, 5, 5], target: [0, 0, 0] } });
    await page.post({ type: "time", t: 1 });
    await page.post({ type: "time", t: 2 });
    expect(page.drawn.map((d) => rounded(d.position))).toEqual([[0, 5, 5], [0, 5, 5]]);
    // The report stays the scene's own camera, not the viewer's.
    expect(rounded(page.views().at(-1).position)).toEqual([2, 0, 10]);
    await page.post({ type: "camera", camera: null });
    expect(rounded(page.drawn.at(-1)!.position)).toEqual([2, 0, 10]);
  });

  it("applies a zoom override and undoes it", async () => {
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1);
    camera.position.set(0, 0, 10);
    const page = await run(() => ({ camera }));
    await page.post({ type: "time", t: 0 });
    expect(page.views()[0].orthographic).toBe(true);
    await page.post({ type: "camera", camera: { position: [0, 0, 10], target: [0, 0, 0], zoom: 3 } });
    expect(page.drawn.at(-1)!.zoom).toBe(3);
    expect(camera.zoom).toBe(1);
  });

  it("speaks world coordinates for a camera mounted on a rig", async () => {
    const rig = new THREE.Group();
    rig.position.set(100, 0, 0);
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 0, 10);
    rig.add(camera);
    const page = await run(() => ({ camera }));
    await page.post({ type: "time", t: 0 });
    expect(rounded(page.views()[0].position)).toEqual([100, 0, 10]);
    await page.post({ type: "camera", camera: { position: [0, 0, 20], target: [0, 0, 0] } });
    expect(rounded(page.drawn.at(-1)!.position)).toEqual([0, 0, 20]);
    expect(rounded(camera.position.toArray())).toEqual([0, 0, 10]);
  });

  // What the viewer does on the first drag: take the reported view, turn it a
  // little, send it back. The picture must not jump.
  for (const [name, pose] of [
    ["looking straight down", (c: any) => (c.position.set(0, 9, 0), (c.rotation.x = -Math.PI / 2))],
    ["looking straight up", (c: any) => (c.position.set(0, -9, 0), (c.rotation.x = Math.PI / 2))],
    ["rolled", (c: any) => (c.position.set(0, 2, 8), (c.rotation.z = 0.5))],
  ] as const) {
    it(`takes over a camera ${name} without a jump`, async () => {
      const camera = new THREE.PerspectiveCamera();
      pose(camera);
      const page = await run(() => ({ camera }));
      await page.post({ type: "time", t: 0 });
      const { position, target, screenUp } = orbit(page.views()[0], 1e-4, 1e-4);
      await page.post({ type: "camera", camera: { position, target, up: screenUp } });
      const [before, after] = [page.drawn[0]!, page.drawn.at(-1)!];
      const dot = before.quaternion.reduce((sum, v, i) => sum + v * after.quaternion[i]!, 0);
      expect(Math.abs(dot)).toBeGreaterThan(0.99999);
      after.position.forEach((v, i) => expect(v).toBeCloseTo(before.position[i]!, 2));
      expect(camera.up.toArray()).toEqual([0, 1, 0]);
    });
  }
});
