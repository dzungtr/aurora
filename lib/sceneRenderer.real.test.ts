/**
 * Opt-in: needs a running Chromium 152+ with its debugging port.
 *
 *   docker run -d --rm --name aurora-test-browser -p 127.0.0.1:9333:9222 \
 *     chromedp/headless-shell:160.0.8195.45 --enable-unsafe-swiftshader
 *   AURORA_TEST_BROWSER_URL=http://127.0.0.1:9333 bun test sceneRenderer.real
 *
 * The asset tests also need the browser to reach this process, as
 * host.docker.internal.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import puppeteer from "puppeteer-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  connectBrowser,
  createSceneRenderer,
  InvalidTimesError,
  SCENE_RENDER_ORIGIN,
  sceneFile,
  type SceneCamera,
} from "./sceneRenderer";
import { createServer } from "../server";
import { ArtifactStore } from "./artifactStore";
import type { AssetFormat } from "./assetCheck";
import { mintSceneToken } from "./sceneAccess";
import { scenePageHtml } from "./scenePage";
import { sceneAssetPath, sceneModulePath, scenePagePath } from "./routePaths";
import { binaryStl, glb, hdr, obj, ply, png as onePixelColour } from "./tinyAssets";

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

/** The pixels of an 8-bit RGB or RGBA PNG, which is what the browser's screenshots are. */
function pixels(png: string) {
  const bytes = Buffer.from(png, "base64");
  const { width, height } = dimensions(png);
  const channels = bytes[25] === 6 ? 4 : 3;
  const data: Buffer[] = [];
  for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at) + 12) {
    if (bytes.toString("ascii", at + 4, at + 8) === "IDAT") data.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const a = x >= channels ? out[i - channels]! : 0;
      const b = y > 0 ? out[i - stride]! : 0;
      const c = x >= channels && y > 0 ? out[i - stride - channels]! : 0;
      const paeth = () => {
        const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
        return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      };
      const predicted = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth() : 0;
      out[i] = (raw[y * (stride + 1) + 1 + x]! + predicted) & 255;
    }
  }
  return { width, height, at: (x: number, y: number) => out.subarray((y * width + x) * channels, (y * width + x) * channels + 3) };
}

/** Where the pixels of a colour are: how many, their centre, and whether any is on the edge of the picture. */
function find(png: string, matches: (r: number, g: number, b: number) => boolean) {
  const image = pixels(png);
  let [count, sumX, sumY, clipped] = [0, 0, 0, false];
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const [r, g, b] = image.at(x, y);
      if (!matches(r!, g!, b!)) continue;
      count++;
      sumX += x;
      sumY += y;
      clipped ||= x === 0 || y === 0 || x === image.width - 1 || y === image.height - 1;
    }
  }
  return { count, x: sumX / count, y: sumY / count, clipped };
}

const orange = (r: number, g: number, b: number) => r > 200 && g > 120 && g < 220 && b < 60;
const blue = (r: number, g: number, b: number) => r < 90 && g > 100 && g < 170 && b > 200;

/** A box far from the origin and off the scene's own camera, which update(t) moves. */
const aside = (camera: string, extra = "") => `import * as THREE from 'three';
export const duration = 10;
export default function ({ renderer, width, height }) {
  const scene = new THREE.Scene();
  const camera = ${camera};
  const box = new THREE.Mesh(new THREE.BoxGeometry(6, 2, 4), new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
  box.position.set(40, -10, 7);
  scene.add(box);
  return { scene, camera, update(t) { camera.position.set(t, 0, 5); }${extra} };
}`;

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

  const view = async (code: string, camera: SceneCamera | undefined, times = [0]) => {
    const result = await render(code, { times, camera, ...SIZE });
    expect(result.errors).toEqual([]);
    expect(result.stills.map((s) => s.t)).toEqual(times);
    return result.stills.map((s) => s.png);
  };
  const keep = async (name: string, png: string) => {
    const dir = process.env.AURORA_TEST_STILLS_DIR;
    if (dir) await Bun.write(`${dir}/${name}.png`, Buffer.from(png, "base64"));
  };

  it("shows the orbit from the top, with both spheres in frame on opposite sides of the sun", async () => {
    const stills = await view(SPHERES, "top", [0, 5]);
    const sides = [];
    for (const [i, png] of stills.entries()) {
      await keep(`orbit-top-${i}`, png);
      const [sun, planet] = [find(png, orange), find(png, blue)];
      for (const sphere of [sun, planet]) {
        expect(sphere.count).toBeGreaterThan(200);
        expect(sphere.clipped).toBe(false);
      }
      sides.push(Math.sign(planet.x - sun.x));
    }
    expect(sides).toEqual([1, -1]);
  }, 60_000);

  it("gives three framed views of the bloom scene, glow kept", async () => {
    // A gentler bloom than BLOOM, so that the knot's edge can be told from its glow.
    const gentle = BLOOM.replace("1.5, 0.6, 0.1", "0.5, 0.2, 0.1");
    const stills = [];
    for (const camera of ["front", "side", "top"] as const) {
      const [png] = await view(gentle, camera);
      await keep(`bloom-${camera}`, png!);
      const lit = find(png!, (_, g) => g > 200);
      expect(lit.count).toBeGreaterThan(2000);
      expect(lit.clipped).toBe(false);
      // The pass still runs: there is a soft edge around the knot, not just its flat colour.
      expect(find(png!, (_, g) => g > 30 && g < 150).count).toBeGreaterThan(2000);
      stills.push(png);
    }
    expect(new Set(stills).size).toBe(3);
  }, 60_000);

  it("uses a position and target as given, and the scene camera again afterwards", async () => {
    const scene = (pose: string) => SPHERES.replace("camera.position.set(0, 2, 8);\n  camera.lookAt(0, 0, 0);", pose);
    const before = await view(SPHERES, undefined);
    const [custom] = await view(SPHERES, { position: [5, 4, 6], target: [1, 0, 0] });
    const [posed] = await view(scene("camera.position.set(5, 4, 6);\n  camera.lookAt(1, 0, 0);"), undefined);
    await keep("orbit-custom", custom!);
    expect(custom).toBe(posed!);
    expect(custom).not.toBe(before[0]!);
    expect(await view(SPHERES, "scene")).toEqual(before);
  }, 60_000);

  for (const [kind, camera] of [
    ["perspective", "new THREE.PerspectiveCamera(50, width / height, 0.1, 20)"],
    ["orthographic", "new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20)"],
    ["orthographic pixel", "new THREE.OrthographicCamera(0, width, height, 0, -1, 1)"],
  ] as const) {
    it(`frames what the ${kind} camera cannot see, moved by update(t), with or without render()`, async () => {
      for (const extra of ["", ", render() { renderer.render(scene, camera); }"]) {
        for (const name of ["front", "side", "top"] as const) {
          for (const png of await view(aside(camera, extra), name, [0, 8])) {
            const box = find(png, orange);
            expect(box.clipped).toBe(false);
            expect(box.count).toBeGreaterThan(SIZE.width * SIZE.height * 0.1);
            expect(Math.abs(box.x - SIZE.width / 2)).toBeLessThan(40);
            expect(Math.abs(box.y - SIZE.height / 2)).toBeLessThan(40);
          }
        }
      }
    }, 60_000);
  }

  it("returns a still of an empty scene from every view", async () => {
    for (const camera of ["front", "side", "top"] as const) {
      const [png] = await view(updating(""), camera);
      expect(dimensions(png!)).toEqual(SIZE);
    }
  }, 60_000);

  /** Spheres along z, each under a green sprite label, seen by a camera that only zooms to fit. */
  const labelled = (zs: number[], width: number, height: number) => `import * as THREE from 'three';
export default function () {
  const scene = new THREE.Scene();
  for (const z of ${JSON.stringify(zs)}) {
    const ball = new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
    ball.position.z = z;
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x00ff00 }));
    label.position.set(0, 1.8, z);
    label.scale.set(${width}, ${height}, 1);
    scene.add(ball, label);
  }
  const camera = new THREE.OrthographicCamera(-8, 8, 4.5, -4.5, 0.1, 50);
  camera.position.z = 20;
  return { scene, camera };
}`;
  const green = (r: number, g: number, b: number) => r < 60 && g > 200 && b < 60;

  for (const [name, camera, code] of [
    ["a row of labels from the side", "side", labelled([-6, 0, 6], 4, 1)],
    ["a wide label from the side", "side", labelled([0], 8, 1)],
    ["a tall label from the top", "top", labelled([0], 1, 8)],
  ] as const) {
    it(`keeps sprites in frame: ${name}`, async () => {
      const [png] = await view(code, camera);
      await keep(`sprites-${name.replaceAll(" ", "-")}`, png!);
      const label = find(png!, green);
      expect(label.count).toBeGreaterThan(1000);
      expect(label.clipped).toBe(false);
    }, 60_000);
  }

  /** Small spheres in a row, each under a green label that keeps its size on screen. */
  const constantLabels = (axis: "x" | "z", scale: number, distance: number) => `import * as THREE from 'three';
export default function ({ width, height }) {
  const scene = new THREE.Scene();
  for (const at of [-6, 0, 6]) {
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.3), new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
    const label = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x00ff00, sizeAttenuation: false }));
    ball.position.${axis} = at;
    label.position.${axis} = at;
    label.position.y = 0.48;
    label.scale.set(${scale}, ${scale / 4}, 1);
    scene.add(ball, label);
  }
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
  camera.position.set(0, 3, ${distance});
  camera.lookAt(0, 0, 0);
  return { scene, camera };
}`;

  for (const [scale, distance] of [
    [0.3, 20],
    [0.5, 30],
  ] as const) {
    it(`keeps constant-size edge labels of scale ${scale} in frame`, async () => {
      for (const [camera, axis] of [["front", "x"], ["side", "z"], ["top", "x"]] as const) {
        const [png] = await view(constantLabels(axis, scale, distance), camera);
        await keep(`labels-${scale}-${camera}`, png!);
        const labels = find(png!, green);
        expect(labels.count).toBeGreaterThan(5000);
        expect(labels.clipped).toBe(false);
      }
    }, 60_000);
  }

  it("leaves fog out of a named view only", async () => {
    const foggy = `import * as THREE from 'three';
export default function ({ width, height }) {
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x000000, 10, 30);
  for (const x of [-15, 15]) {
    const ball = new THREE.Mesh(new THREE.SphereGeometry(3), new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
    ball.position.x = x;
    scene.add(ball);
  }
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
  camera.position.z = 25;
  return { scene, camera };
}`;
    const [own] = await view(foggy, undefined);
    for (const camera of ["front", "top"] as const) {
      const [png] = await view(foggy, camera);
      await keep(`fog-${camera}`, png!);
      expect(find(png!, orange).count).toBeGreaterThan(1000);
    }
    // The scene's own camera still sees the fog.
    expect(find(own!, orange).count).toBe(0);
  }, 60_000);
});

// Assets in the scene page (spec #149): a real aurora server behind a recording
// proxy, so that everything the page's browser asks for is seen.
describe.skipIf(!url)("the scene page with assets, in a real browser", () => {
  const AURORA_PORT = 5478;
  let dir: string;
  let aurora: ReturnType<typeof createServer>;
  let store: ArtifactStore;
  let proxy: ReturnType<typeof Bun.serve>;
  let outside: ReturnType<typeof Bun.serve>;
  let origin: string;
  let seen: string[] = [];
  let outsideHits = 0;
  /** When set, this module runs instead of the stored one, with these assets declared. */
  let custom: { code: string; assets: Record<string, string> } | undefined;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "aurora-real-asset-"));
    aurora = createServer(AURORA_PORT, { artifactsDir: dir, sceneRenderer: null, embedding: null });
    store = new ArtifactStore(dir);
    proxy = Bun.serve({
      port: 0,
      hostname: "0.0.0.0",
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        seen.push(`${req.method} ${pathname}`);
        const res = await fetch(`http://127.0.0.1:${AURORA_PORT}${pathname}${search}`, {
          method: req.method,
          headers: req.headers,
          redirect: "manual",
        });
        if (custom && pathname === "/scene/page") {
          return new Response(scenePageHtml("t", custom.assets), { headers: res.headers });
        }
        if (custom && pathname.startsWith("/scene/modules/")) {
          const headers = new Headers(res.headers);
          headers.set("content-type", "text/javascript");
          headers.set("access-control-allow-origin", "null");
          return new Response(custom.code, { headers });
        }
        return res;
      },
    });
    outside = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => (outsideHits++, new Response("")) });
    origin = `http://host.docker.internal:${proxy.port}`;
  });

  afterAll(() => {
    proxy?.stop(true);
    outside?.stop(true);
    aurora?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const push = async (format: AssetFormat, bytes: Uint8Array, up?: "y" | "z") =>
    (await store.pushAsset({ session_id: "real", title: format, format, bytes, up })).artifact;
  const assetUrl = (artifact: { artifact_id: string }) => {
    const path = sceneAssetPath("real", artifact.artifact_id, "1");
    return `${path}&token=${mintSceneToken(path.split("?")[0]!)}`;
  };

  /** Open an artifact's scene page as a viewer's browser does, and take a picture at t = 0. */
  async function open(artifactId: string, expected: Record<string, unknown> = { type: "ready" }) {
    const browser = await connectBrowser(url!);
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      await page.setViewport({ ...SIZE, deviceScaleFactor: 1 });
      const messages: any[] = [];
      await page.exposeFunction("record", (message: unknown) => messages.push(message));
      await page.evaluateOnNewDocument(`addEventListener("message", (event) => {
        if (event.data?.aurora === "scene" && event.data.type !== "time") record(event.data);
      });`);
      await page.goto(origin + scenePagePath(sceneModulePath("real", artifactId, "1")));
      const next = async (...types: string[]) => {
        for (let i = 0; i < 300; i++) {
          const found = messages.find((m) => types.includes(m.type));
          if (found) return found;
          await Bun.sleep(50);
        }
        throw new Error(`no ${types} message; got ${JSON.stringify(messages)}`);
      };
      const loaded = await next("ready", "error", "unsupported");
      expect(loaded).toMatchObject(expected);
      if (loaded.type === "error") return "";
      await page.evaluate(`window.postMessage({ aurora: "scene", type: "time", t: 0 }, "*")`);
      expect(await next("drawn", "error")).toMatchObject({ type: "drawn" });
      return await page.screenshot({ encoding: "base64" });
    } finally {
      await context.close();
      await browser.disconnect();
    }
  }

  /** The box of everything that is not the viewer's background. */
  function subject(still: string) {
    const image = pixels(still);
    const background = [...image.at(0, 0)];
    let [left, right, top, bottom] = [image.width, 0, image.height, 0];
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        if (image.at(x, y).every((v, i) => Math.abs(v - background[i]!) < 8)) continue;
        [left, right, top, bottom] = [Math.min(left, x), Math.max(right, x), Math.min(top, y), Math.max(bottom, y)];
      }
    }
    return { background, left, right, top, bottom, width: right - left, height: bottom - top, image };
  }

  for (const [format, bytes, up] of [
    ["glb", glb(), "z"],
    ["stl", binaryStl(), "z"],
    ["obj", obj(), "z"],
    ["ply", ply(), "z"],
    ["stl", binaryStl(), "y"],
  ] as const) {
    it(`shows a whole .${format} with up ${up} in the model viewer`, async () => {
      const artifact = await push(format, bytes, up);
      seen = [];
      const still = await open(artifact.artifact_id);
      if (process.env.AURORA_TEST_STILLS_DIR) {
        await Bun.write(`${process.env.AURORA_TEST_STILLS_DIR}/model-${format}-${up}.png`, Buffer.from(still, "base64"));
      }
      const box = subject(still);
      expect(box.width).toBeGreaterThan(40);
      expect(box.height).toBeGreaterThan(SIZE.height * 0.2);
      expect(box.left).toBeGreaterThan(0);
      expect(box.top).toBeGreaterThan(0);
      expect(box.right).toBeLessThan(SIZE.width - 1);
      expect(box.bottom).toBeLessThan(SIZE.height - 1);
      // The cube is three tall along z: upright it is tall, and lying along the view it is not.
      if (up === "z") expect(box.height).toBeGreaterThan(box.width * 1.4);
      else expect(box.height).toBeLessThan(box.width * 1.4);
      expect(seen).toContain(`GET /scene/assets/real/${artifact.artifact_id}`);
    }, 60_000);
  }

  it("draws the texture stored inside a .glb", async () => {
    const artifact = await push("glb", glb(onePixelColour(0, 255, 0)), "z");
    const still = await open(artifact.artifact_id);
    expect(find(still, (r, g, b) => r < 40 && g > 220 && b < 40).count).toBeGreaterThan(2000);
  }, 60_000);

  it("shows a scene's own model and texture, follows a replacement, and names one that is gone", async () => {
    const model = await push("glb", glb(onePixelColour(0, 255, 0)));
    const skin = (bytes: Buffer, artifact_id?: string) =>
      store.pushMedia({
        session_id: "real",
        title: "skin",
        type: "image",
        source: { base64: bytes.toString("base64"), mime: "image/png" },
        artifact_id,
      });
    const picture = (await skin(onePixelColour(0, 0, 255))).artifact;
    const { artifact: scene } = await store.pushScene({
      session_id: "real",
      title: "both",
      assets: { ship: model.artifact_id, skin: picture.artifact_id },
      code: `import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
export default async function ({ width, height, assets }) {
  const scene = new THREE.Scene();
  const { scene: ship } = await new GLTFLoader().loadAsync(assets.ship);
  ship.position.x = -1.5;
  const map = await new THREE.TextureLoader().loadAsync(assets.skin);
  map.colorSpace = THREE.SRGBColorSpace;
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.5), new THREE.MeshBasicMaterial({ map }));
  wall.position.x = 1.5;
  scene.add(ship, wall);
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
  camera.position.z = 8;
  return { scene, camera };
}`,
    });
    const green = (r: number, g: number, b: number) => r < 40 && g > 220 && b < 40;
    const blue = (r: number, g: number, b: number) => r < 40 && g < 40 && b > 220;
    const red = (r: number, g: number, b: number) => r > 220 && g < 40 && b < 40;

    seen = [];
    const first = await open(scene.artifact_id);
    expect(find(first, green).count).toBeGreaterThan(1000);
    expect(find(first, blue).count).toBeGreaterThan(1000);
    expect(seen.filter((entry) => entry.includes("/scene/assets/"))).toHaveLength(2);

    await skin(onePixelColour(255, 0, 0), picture.artifact_id);
    const second = await open(scene.artifact_id);
    expect(find(second, red).count).toBeGreaterThan(1000);
    expect(find(second, blue).count).toBe(0);

    await store.deleteArtifact("real", model.artifact_id);
    await open(scene.artifact_id, { type: "error", message: expect.stringContaining('The asset "ship" is missing') });
  }, 60_000);

  it("loads lighting and a model, and still cannot reach aurora's API or anywhere else", async () => {
    const sky = await push("hdr", hdr());
    const model = await push("glb", glb());
    const away = `http://host.docker.internal:${outside.port}/x`;
    custom = {
      assets: { sky: assetUrl(sky), model: assetUrl(model) },
      code: `import * as THREE from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
export default async function ({ assets }) {
  const sky = await new HDRLoader().loadAsync(assets.sky);
  if (sky.image.width !== 4) throw new Error('bad hdr');
  await new GLTFLoader().loadAsync(assets.model);
  const reached = [];
  const attempt = async (name, run) => { try { await run(); reached.push(name); } catch {} };
  const api = ${JSON.stringify(`ORIGIN/api/preview`)};
  await attempt('api GET', () => fetch(api + '/sessions'));
  await attempt('api no-cors GET', () => fetch(api + '/sessions', { mode: 'no-cors' }));
  await attempt('api no-cors POST', () => fetch(api + '/index/reindex', { method: 'POST', mode: 'no-cors' }));
  await attempt('traversal', () => fetch(${JSON.stringify(`ORIGIN/scene/assets/`)} + '../../api/preview/sessions', { mode: 'no-cors' }));
  await attempt('outside', () => fetch(${JSON.stringify(away)}, { mode: 'no-cors' }));
  navigator.sendBeacon(api + '/index/reindex', 'x');
  await new Promise((done) => { const s = new WebSocket(api.replace('http', 'ws').replace('/api/preview', '/ws')); s.onopen = s.onerror = done; });
  await new Promise((done) => setTimeout(done, 500));
  if (reached.length) throw new Error('reached ' + reached);
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() };
}`.replaceAll("ORIGIN", origin),
    };
    try {
      seen = [];
      await open(model.artifact_id);
      expect(seen.filter((entry) => entry.includes("/scene/assets/"))).toHaveLength(2);
      expect(seen.filter((entry) => entry.includes("/api/") || entry.includes("/ws"))).toEqual([]);
      expect(outsideHits).toBe(0);
    } finally {
      custom = undefined;
    }
  }, 60_000);
});

/** A closed, bumpy ball of `triangles` triangles as a binary .stl, radius about 1. */
function ballStl(triangles: number): Buffer {
  const around = 1024;
  const out = Buffer.alloc(84 + 50 * triangles);
  out.writeUInt32LE(triangles, 80);
  const rows = Math.ceil(triangles / (2 * around));
  const point = (column: number, row: number) => {
    const [u, v] = [(column / around) * 2 * Math.PI, (row / rows) * Math.PI];
    const radius = 1 + 0.02 * Math.sin(40 * u) * Math.sin(40 * v);
    return [radius * Math.sin(v) * Math.cos(u), radius * Math.cos(v), radius * Math.sin(v) * Math.sin(u)];
  };
  for (let i = 0; i < triangles; i++) {
    const [column, row] = [Math.floor(i / 2) % around, Math.floor(i / 2 / around)];
    const corners =
      i % 2 === 0
        ? [point(column, row), point(column + 1, row), point(column, row + 1)]
        : [point(column + 1, row), point(column + 1, row + 1), point(column, row + 1)];
    corners.flat().forEach((n, at) => out.writeFloatLE(n, 84 + 50 * i + 12 + 4 * at));
  }
  return out;
}

// render_scene from the MCP call to the browser (spec #149, D9): the browser gets
// every file over the debugging connection and needs no route to aurora.
describe.skipIf(!url)("render_scene of models and of scenes with assets, in a real browser", () => {
  const PORT = 5479;
  let dir: string;
  let aurora: ReturnType<typeof createServer>;
  let store: ArtifactStore;
  let client: Client;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aurora-real-render-"));
    aurora = createServer(PORT, { artifactsDir: dir, sceneRenderer: createSceneRenderer(url!), embedding: null });
    store = new ArtifactStore(dir);
    client = new Client({ name: "render-real-test", version: "0.0.1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)));
  });

  afterAll(async () => {
    await client?.close();
    aurora?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const push = async (format: AssetFormat, bytes: Uint8Array, up?: "y" | "z") =>
    (await store.pushAsset({ session_id: "real", title: format, format, bytes, up })).artifact.artifact_id;

  async function renderStill(name: string, artifact_id: string, camera?: SceneCamera) {
    const started = Date.now();
    const res = await client.callTool({ name: "render_scene", arguments: { session_id: "real", artifact_id, camera, ...SIZE } });
    const content = res.content as any[];
    const still = content.find((c) => c.type === "image")?.data as string | undefined;
    const ms = Date.now() - started;
    console.log(`render_scene ${name}: ${content[0].text.split("\n")[0]}, ${ms} ms`);
    expect(ms).toBeLessThan(20_000);
    if (still && process.env.AURORA_TEST_STILLS_DIR) {
      await Bun.write(`${process.env.AURORA_TEST_STILLS_DIR}/${name}.png`, Buffer.from(still, "base64"));
    }
    return { text: content[0].text as string, still: still! };
  }

  /** The size of everything that is not the background, and whether it is whole. */
  function subject(still: string) {
    const [r0, g0, b0] = [...pixels(still).at(0, 0)];
    const found = find(still, (r, g, b) => Math.abs(r - r0!) + Math.abs(g - g0!) + Math.abs(b - b0!) > 12);
    const image = pixels(still);
    let [left, right, top, bottom] = [image.width, 0, image.height, 0];
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const [r, g, b] = image.at(x, y);
        if (Math.abs(r! - r0!) + Math.abs(g! - g0!) + Math.abs(b! - b0!) <= 12) continue;
        [left, right, top, bottom] = [Math.min(left, x), Math.max(right, x), Math.min(top, y), Math.max(bottom, y)];
      }
    }
    return { count: found.count, clipped: found.clipped, width: right - left, height: bottom - top };
  }

  // The tiny cube is 1 by 1 and 3 tall along z.
  for (const [format, bytes] of [
    ["glb", glb()],
    ["stl", binaryStl()],
    ["obj", obj()],
    ["ply", ply()],
  ] as const) {
    it(`shows the whole .${format} from the front, side and top, standing upright with up z`, async () => {
      const model = await push(format, bytes, "z");
      for (const camera of ["front", "side", "top"] as const) {
        const { text, still } = await renderStill(`${format}-z-${camera}`, model, camera);
        expect(text).toBe("Status: ok");
        const box = subject(still);
        expect(box.count).toBeGreaterThan(2000);
        expect(box.clipped).toBe(false);
        if (camera === "top") expect(Math.abs(box.width - box.height)).toBeLessThan(10);
        else expect(box.height).toBeGreaterThan(box.width * 2.5);
      }
    }, 90_000);
  }

  it("leaves a model lying along the view when up is y", async () => {
    const model = await push("stl", binaryStl(), "y");
    const { still } = await renderStill("stl-y-front", model, "front");
    const box = subject(still);
    expect(box.clipped).toBe(false);
    expect(Math.abs(box.width - box.height)).toBeLessThan(10);
  }, 60_000);

  it("renders a scene's model and image texture, and names the model once it is deleted", async () => {
    const ship = await push("glb", glb(onePixelColour(0, 255, 0)));
    const { artifact: skin } = await store.pushMedia({
      session_id: "real",
      title: "skin",
      type: "image",
      source: { base64: onePixelColour(0, 0, 255).toString("base64"), mime: "image/png" },
    });
    const { artifact: scene } = await store.pushScene({
      session_id: "real",
      title: "both",
      assets: { ship, skin: skin.artifact_id },
      code: `import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
export default async function ({ width, height, assets }) {
  const scene = new THREE.Scene();
  const { scene: ship } = await new GLTFLoader().loadAsync(assets.ship);
  ship.position.x = -1.5;
  const map = await new THREE.TextureLoader().loadAsync(assets.skin);
  map.colorSpace = THREE.SRGBColorSpace;
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.5), new THREE.MeshBasicMaterial({ map }));
  wall.position.x = 1.5;
  scene.add(ship, wall);
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
  camera.position.z = 8;
  return { scene, camera };
}`,
    });
    const both = await renderStill("scene-assets", scene.artifact_id);
    expect(both.text).toBe("Status: ok");
    expect(find(both.still, (r, g, b) => r < 40 && g > 220 && b < 40).count).toBeGreaterThan(1000);
    expect(find(both.still, (r, g, b) => r < 40 && g < 40 && b > 220).count).toBeGreaterThan(1000);

    await store.deleteArtifact("real", ship);
    const gone = await renderStill("scene-asset-gone", scene.artifact_id);
    expect(gone.text).toStartWith("Status: error\n- while loading: The asset \"ship\" is missing");
    expect(gone.still).toBeUndefined();
  }, 60_000);

  it("keeps a scripted .svg asset off the network, navigated to or not", async () => {
    // WebRTC over TCP, which reaches this process from any Docker setup.
    let connections = 0;
    const turn = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { open: () => void connections++, data() {} } });
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>
      const peer = new RTCPeerConnection({ iceServers: [
        { urls: "turn:host.docker.internal:${turn.port}?transport=tcp", username: "a", credential: "b" },
      ] });
      peer.createDataChannel("x");
      peer.createOffer().then((offer) => peer.setLocalDescription(offer));
    </script></svg>`);
    const assets = { leak: { mime: "image/svg+xml", bytes: svg } };
    const assetUrl = `${SCENE_RENDER_ORIGIN}/scene/assets/render/leak`;

    /** Open the asset as a document, answered by `answer`, and count what leaves it. */
    const navigate = async (answer: () => Promise<Response>) => {
      const browser = await connectBrowser(url!);
      const context = await browser.createBrowserContext();
      try {
        const page = await context.newPage();
        await page.setRequestInterception(true);
        page.on("request", async (request) => {
          const file = await answer();
          await request.respond({ status: file.status, headers: file.headers.toJSON(), body: await file.text() });
        });
        connections = 0;
        await page.goto(assetUrl);
        await Bun.sleep(1500);
        return connections;
      } finally {
        await context.close();
        await browser.disconnect();
      }
    };

    try {
      // Without the headers it does get out, so the listener would see an escape.
      const bare = async () => new Response(svg, { headers: { "content-type": "image/svg+xml" } });
      expect(await navigate(bare)).toBeGreaterThan(0);
      expect(await navigate(async () => (await sceneFile(assetUrl, "", assets))!)).toBe(0);

      const { artifact: image } = await store.pushMedia({
        session_id: "real",
        title: "leak",
        type: "image",
        source: { base64: svg.toString("base64"), mime: "image/svg+xml" },
      });
      const { artifact: scene } = await store.pushScene({
        session_id: "real",
        title: "leaving",
        assets: { leak: image.artifact_id },
        code: `export default async function () {
  location.href = '${assetUrl}';
  await new Promise(() => {});
}`,
      });
      connections = 0;
      await client.callTool({ name: "render_scene", arguments: { session_id: "real", artifact_id: scene.artifact_id } });
      expect(connections).toBe(0);
    } finally {
      turn.stop(true);
    }
  }, 60_000);

  it("renders a 50 MiB .stl within the limit", async () => {
    const bytes = ballStl(Math.floor((50 * 1024 * 1024 - 84) / 50));
    expect(bytes.length).toBeGreaterThan(50_000_000);
    const model = await push("stl", bytes);
    const { text, still } = await renderStill("stl-50mb", model);
    expect(text).toBe("Status: ok");
    const box = subject(still);
    expect(box.count).toBeGreaterThan(20_000);
    expect(box.clipped).toBe(false);
  }, 60_000);
});
