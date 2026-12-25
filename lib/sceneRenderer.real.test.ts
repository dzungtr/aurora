/**
 * Opt-in: needs a running Chromium 152+ with its debugging port.
 *
 *   docker run -d --rm --name aurora-test-browser -p 127.0.0.1:9333:9222 \
 *     chromedp/headless-shell:160.0.8195.45 --enable-unsafe-swiftshader
 *   AURORA_TEST_BROWSER_URL=http://127.0.0.1:9333 bun test sceneRenderer.real
 */
import { describe, it, expect } from "bun:test";
import puppeteer from "puppeteer-core";
import { connectBrowser, createSceneRenderer, InvalidTimesError } from "./sceneRenderer";

const url = process.env.AURORA_TEST_BROWSER_URL;
const SIZE = { width: 768, height: 432 };

const SPHERES = `import * as THREE from 'three';
export const duration = 10;
export default function ({ width, height }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
  camera.position.set(0, 2, 8);
  camera.lookAt(0, 0, 0);
  const ball = (radius, color) => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 16), new THREE.MeshBasicMaterial({ color }));
    scene.add(mesh);
    return mesh;
  };
  ball(1, 0xffaa00);
  const moon = ball(0.4, 0x3388ff);
  return { scene, camera, update(t) { moon.position.set(3 * Math.cos(t / 2), 0, 3 * Math.sin(t / 2)); } };
}`;

const BLOOM = `import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
export default function ({ renderer, width, height }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
  camera.position.z = 6;
  scene.add(new THREE.Mesh(new THREE.TorusKnotGeometry(1.2, 0.3, 128, 32), new THREE.MeshBasicMaterial({ color: 0x00ffcc })));
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(width, height), 1.5, 0.6, 0.1));
  return { scene, camera, render() { composer.render(); } };
}`;

/** A blank scene running `body` in update(t). */
const updating = (body: string) => `import * as THREE from 'three';
export const duration = 10;
export default function () {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), update(t) { ${body} } };
}`;

const dimensions = (png: string) => {
  const bytes = Buffer.from(png, "base64");
  expect(bytes.subarray(1, 4).toString()).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

describe.skipIf(!url)("createSceneRenderer with a real browser", () => {
  const render = createSceneRenderer(url!);
  const timed = async (code: string, times?: number[], size = SIZE) => {
    const started = Date.now();
    const result = await render(code, { times, ...size });
    const ms = Date.now() - started;
    console.log(`render_scene: ${result.status}, ${result.stills.length} still(s), ${ms} ms`);
    expect(ms).toBeLessThan(20_000);
    return result;
  };

  it("gives three different stills of an orbit, at the size asked for", async () => {
    const result = await timed(SPHERES);
    expect(result.status).toBe("ok");
    expect(result.stills.map((s) => s.t)).toEqual([0, 5, 9.5]);
    expect(new Set(result.stills.map((s) => s.png)).size).toBe(3);
    expect(dimensions(result.stills[0]!.png)).toEqual(SIZE);
    const large = await timed(SPHERES, [1], { width: 1280, height: 1280 });
    expect(dimensions(large.stills[0]!.png)).toEqual({ width: 1280, height: 1280 });
  }, 60_000);

  it("draws a static bloom scene, with something in the still", async () => {
    const result = await timed(BLOOM);
    expect(result.status).toBe("ok");
    expect(result.stills.map((s) => s.t)).toEqual([0]);
    const blank = await timed(updating(""), [0]);
    expect(result.stills[0]!.png.length).toBeGreaterThan(blank.stills[0]!.png.length * 4);
    if (process.env.AURORA_TEST_STILLS_DIR) {
      await Bun.write(`${process.env.AURORA_TEST_STILLS_DIR}/bloom.png`, Buffer.from(result.stills[0]!.png, "base64"));
      const orbit = await timed(SPHERES);
      for (const { t, png } of orbit.stills) {
        await Bun.write(`${process.env.AURORA_TEST_STILLS_DIR}/orbit-${t}.png`, Buffer.from(png, "base64"));
      }
    }
  }, 60_000);

  it("keeps the stills that worked and gives each error its time", async () => {
    const result = await timed(updating("if (t > 4) throw new Error('boom');"), [0, 5, 2, 9]);
    expect(result.status).toBe("error");
    expect(result.stills.map((s) => s.t)).toEqual([0, 2]);
    expect(result.errors).toEqual([{ t: 5, message: "boom" }, { t: 9, message: "boom" }]);
  }, 60_000);

  it("reports a load error without a time", async () => {
    const result = await timed("import { Nope } from 'three';\nexport default Nope;");
    expect(result.status).toBe("error");
    expect(result.stills).toEqual([]);
    expect(result.errors[0]!.message).toContain("Nope");
    expect(result.errors[0]!.t).toBeUndefined();
  }, 60_000);

  it("rejects a time past the scene's duration", async () => {
    await expect(render(SPHERES, { times: [11], ...SIZE })).rejects.toBeInstanceOf(InvalidTimesError);
  }, 60_000);

  for (const [label, code, at] of [
    ["at load", "export default function () { while (true) {} }", undefined],
    ["in update(t)", updating("if (t > 4) while (true) {}"), 5],
  ] as const) {
    it(`stops an endless loop ${label}, and the next render works`, async () => {
      const result = await timed(code, [0, 5]);
      expect(result.status).toBe("timeout");
      expect(result.stills).toHaveLength(at === undefined ? 0 : 1);
      expect(result.errors.at(-1)!.t).toBe(at);
      expect((await timed(SPHERES, [0])).status).toBe("ok");
    }, 60_000);
  }

  it("bounds what a scene that floods the renderer can report", async () => {
    const result = await timed(
      updating(
        "for (let i = 0; i < 20000; i++) window.postMessage({ aurora: 'scene', type: 'error', message: i + 'x'.repeat(10000) }, '*');"
      ),
      [0, 5]
    );
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.length).toBeLessThanOrEqual(20);
    for (const { message } of result.errors) expect(message.length).toBeLessThanOrEqual(2000);
  }, 60_000);

  /** Browser contexts other than the default one. */
  const openContexts = async () => {
    const browser = await puppeteer.connect({ browserURL: url! });
    const session = await browser.target().createCDPSession();
    const { browserContextIds } = await session.send("Target.getBrowserContexts");
    await browser.disconnect();
    return browserContextIds.length;
  };

  it("leaves no context behind when the connection closes, or the context arrives late", async () => {
    const before = await openContexts();
    const browser = await connectBrowser(url!);
    await browser.createBrowserContext();
    expect(await openContexts()).toBe(before + 1);
    await browser.disconnect();
    await Bun.sleep(500);
    expect(await openContexts()).toBe(before);

    const late = createSceneRenderer(url!, {
      connectMs: 100,
      connect: async (at) => {
        await Bun.sleep(300);
        return connectBrowser(at);
      },
    });
    await expect(late(SPHERES, SIZE)).rejects.toThrow("unreachable");
    await Bun.sleep(1500);
    expect(await openContexts()).toBe(before);
  }, 60_000);

  it("fits the least compressible still at the largest size", async () => {
    const result = await timed(
      `import * as THREE from 'three';
export default function () {
  const data = new Uint8Array(1280 * 1280 * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i & 3) === 3 ? 255 : (Math.random() * 256) | 0;
  const map = new THREE.DataTexture(data, 1280, 1280);
  map.needsUpdate = true;
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map })));
  return { scene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1) };
}`,
      [0],
      { width: 1280, height: 1280 }
    );
    expect(result.status).toBe("ok");
    console.log(`noise still: ${result.stills[0]!.png.length} base64 characters`);
    expect(result.stills[0]!.png.length).toBeGreaterThan(5_000_000);
  }, 60_000);

  it("drops oversized messages and console output in the page", async () => {
    const result = await timed(
      updating(`const big = 'x'.repeat(20e6);
        console.log(big);
        auroraSceneMessage({ type: 'error', message: big });
        puppeteer_auroraSceneMessage(big);
        window.postMessage({ aurora: 'scene', type: 'error', message: big }, '*');`),
      [0]
    );
    expect(result.status).toBe("error");
    expect(result.errors).toEqual([{ t: 0, message: "x".repeat(2000) }]);
  }, 60_000);

  it("drops the connection on a message that gets past the page, leaving nothing behind", async () => {
    const before = await openContexts();
    // Chrome reports an uncaught error to the debugger in full, whatever the page does.
    const code = `setTimeout(() => { throw new Error('x'.repeat(20e6)); });
await new Promise(() => {});
export default function () {}`;
    await expect(render(code, { times: [0], ...SIZE })).rejects.toThrow("connection to the rendering browser was lost");
    await Bun.sleep(1500);
    expect(await openContexts()).toBe(before);
    expect((await timed(SPHERES, [0])).status).toBe("ok");
  }, 60_000);

  const noise = (size: number) => `const canvas = document.createElement('canvas');
  canvas.width = canvas.height = ${size};
  const context = canvas.getContext('2d');
  const pixels = context.createImageData(${size}, ${size});
  for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = (i & 3) === 3 ? 255 : (Math.random() * 256) | 0;
  context.putImageData(pixels, 0, 0);`;
  const textured = (size: number, map: string) => `import * as THREE from 'three';
export default async function () {
  ${noise(size)}
  const map = ${map};
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map })));
  return { scene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1) };
}`;

  it("names a large data: image as the cause, and draws it the ways it suggests", async () => {
    const before = await openContexts();
    const load = (source: string) => `await new THREE.TextureLoader().loadAsync(${source})`;
    const failure = render(textured(2048, load("canvas.toDataURL()")), { times: [0], ...SIZE });
    await expect(failure).rejects.toThrow("data: URL");
    await Bun.sleep(1500);
    expect(await openContexts()).toBe(before);
    for (const map of [
      "new THREE.CanvasTexture(canvas)",
      load("URL.createObjectURL(await new Promise((done) => canvas.toBlob(done)))"),
    ]) {
      expect((await timed(textured(2048, map), [0])).status).toBe("ok");
    }
  }, 60_000);

  it("stops a scene that makes the browser send too much in total, leaving nothing behind", async () => {
    const before = await openContexts();
    const code = `let sent = 0;
const go = () => {
  for (let i = 0; i < 20 && sent < 1500; i++) new Image().src = 'https://scene.aurora.invalid/' + 'x'.repeat(1.9e6) + sent++;
  if (sent < 1500) setTimeout(go, 0);
};
go();
await new Promise(() => {});
export default function () {}`;
    await expect(render(code, { times: [0], ...SIZE })).rejects.toThrow("in total");
    await Bun.sleep(1500);
    expect(await openContexts()).toBe(before);
    expect((await timed(SPHERES, [0])).status).toBe("ok");
  }, 60_000);

  it("fits six of the least compressible stills at the largest size", async () => {
    const still = textured(1280, "new THREE.CanvasTexture(canvas)").replace(
      "export default",
      "export const duration = 10;\nexport default"
    );
    const result = await timed(still, [0, 1, 2, 3, 4, 5], { width: 1280, height: 1280 });
    expect(result.status).toBe("ok");
    expect(result.stills).toHaveLength(6);
  }, 60_000);

  it("gives a scene no network beyond its own files", async () => {
    let hits = 0;
    const outside = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => (hits++, new Response("")) });
    try {
      const target = `http://host.docker.internal:${outside.port}/x`;
      const result = await timed(`import * as THREE from 'three';
export default async function () {
  let reached = false;
  await fetch(${JSON.stringify(target)}, { mode: 'no-cors' }).then(() => (reached = true), () => {});
  await new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = ${JSON.stringify(target)}; });
  if (reached) throw new Error('reached');
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() };
}`);
      expect(result.status).toBe("ok");
      expect(hits).toBe(0);
    } finally {
      outside.stop(true);
    }
  }, 60_000);
});
