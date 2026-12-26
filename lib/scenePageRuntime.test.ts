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
async function run(build: () => { camera: any; scene?: any; update?(t: number): void; render?(): void }) {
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
  const drawn: { position: number[]; quaternion: number[]; zoom: number; viewProjection: any }[] = [];
  class Renderer {
    debug = {};
    setPixelRatio() {}
    setSize() {}
    render(_: unknown, camera: any) {
      const position = camera.getWorldPosition(new THREE.Vector3()).toArray();
      const quaternion = camera.getWorldQuaternion(new THREE.Quaternion()).toArray();
      const viewProjection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      drawn.push({ position, quaternion, zoom: camera.zoom, viewProjection });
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

/** Meshes far from the origin and from each other, much wider than they are tall or deep. */
function spread() {
  const scene = new THREE.Scene();
  const meshes = [
    [20, 5, -3],
    [60, 8, 4],
  ].map((at) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(...at);
    scene.add(mesh);
    return mesh;
  });
  return { scene, meshes };
}

/** The corners of each mesh's box, where the drawn camera put them: inside the picture from -1 to 1. */
function projected(meshes: any[], { viewProjection }: { viewProjection: any }) {
  return meshes.flatMap((mesh) => {
    const box = new THREE.Box3().setFromObject(mesh);
    return [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
      new THREE.Vector3(
        (i & 1 ? box.max : box.min).x,
        (i & 2 ? box.max : box.min).y,
        (i & 4 ? box.max : box.min).z
      ).applyMatrix4(viewProjection)
    );
  });
}

function expectFramed(points: any[]) {
  for (const axis of ["x", "y", "z"]) for (const point of points) expect(Math.abs(point[axis])).toBeLessThanOrEqual(1);
  // Fills a good part of the picture, not a dot in the middle of it.
  expect(Math.max(...points.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y))))).toBeGreaterThan(0.75);
}

/** Where the named view looks from, and which world axes run right and up in its picture. */
const VIEWS = [
  ["front", [0, 0, 1], [1, 0, 0], [0, 1, 0]],
  ["side", [1, 0, 0], [0, 0, -1], [0, 1, 0]],
  ["top", [0, 1, 0], [1, 0, 0], [0, 0, -1]],
] as const;

const CAMERAS = {
  perspective: () => new THREE.PerspectiveCamera(50, 2, 0.1, 100),
  "narrow perspective, clipping planes too tight": () => new THREE.PerspectiveCamera(5, 2, 4, 6),
  orthographic: () => new THREE.OrthographicCamera(-4, 4, 2, -2, 0.1, 10),
  "orthographic with its origin in a corner": () => new THREE.OrthographicCamera(0, 800, 400, 0, -1, 1),
};

describe("scene page named views", () => {
  for (const [kind, make] of Object.entries(CAMERAS)) {
    it(`frames the whole scene from the front, side and top: ${kind}`, async () => {
      const { scene, meshes } = spread();
      const camera = make();
      camera.position.set(0, 0, 5);
      const before = camera.projectionMatrix.clone();
      const { near, far, zoom } = camera;
      const page = await run(() => ({ camera, scene }));
      await page.post({ type: "time", t: 0 });
      for (const [name, from, right, up] of VIEWS) {
        await page.post({ type: "camera", camera: name });
        const drawn = page.drawn.at(-1)!;
        expectFramed(projected(meshes, drawn));
        const rotation = new THREE.Quaternion(...drawn.quaternion);
        const axis = (v: number[]) => rounded(new THREE.Vector3(...v).applyQuaternion(rotation).toArray());
        expect(axis([0, 0, 1])).toEqual([...from]);
        expect(axis([1, 0, 0])).toEqual([...right]);
        expect(axis([0, 1, 0])).toEqual([...up]);
      }
      // The scene's camera is left as it was.
      expect([camera.near, camera.far, camera.zoom]).toEqual([near, far, zoom]);
      expect(camera.projectionMatrix.equals(before)).toBe(true);
      expect(camera.position.toArray()).toEqual([0, 0, 5]);
      expect(camera.up.toArray()).toEqual([0, 1, 0]);
      await page.post({ type: "camera", camera: null });
      expect(page.drawn.at(-1)!.viewProjection.elements).toEqual(page.drawn[0]!.viewProjection.elements);
    });
  }

  it("fits what the scene holds at t, under a custom render() and a camera moved by update(t)", async () => {
    const { scene, meshes } = spread();
    const camera = new THREE.PerspectiveCamera(50, 2, 0.1, 100);
    let renders = 0;
    const page: Awaited<ReturnType<typeof run>> = await run(() => ({
      camera,
      scene,
      update: (t) => {
        meshes[1].position.x = 60 + 40 * t;
        camera.position.set(t, 0, 10);
      },
      render: () => {
        renders++;
        camera.updateWorldMatrix(true, false);
        seen.push(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      },
    }));
    const seen: any[] = [];
    await page.post({ type: "camera", camera: "top" });
    for (const t of [0, 5]) {
      await page.post({ type: "time", t });
      expectFramed(projected(meshes, { viewProjection: seen.at(-1) }));
    }
    expect(renders).toBe(2);
  });

  it("leaves out what is hidden and what rides on the camera", async () => {
    const { scene, meshes } = spread();
    const camera = new THREE.PerspectiveCamera(50, 2, 0.1, 100);
    const hud = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    hud.position.set(0, 0, -5000);
    camera.add(hud);
    const hidden = new THREE.Group();
    hidden.visible = false;
    hidden.add(new THREE.Mesh(new THREE.BoxGeometry(5000, 5000, 5000)));
    scene.add(camera, hidden);
    const page = await run(() => ({ camera, scene }));
    await page.post({ type: "camera", camera: "front" });
    await page.post({ type: "time", t: 0 });
    expectFramed(projected(meshes, page.drawn.at(-1)!));
  });

  it("frames every instance of an instanced mesh", async () => {
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), 2);
    mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-30, 0, 0));
    mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(30, 0, 0));
    const scene = new THREE.Scene().add(mesh);
    const page = await run(() => ({ camera: new THREE.PerspectiveCamera(50, 2, 0.1, 100), scene }));
    await page.post({ type: "camera", camera: "front" });
    await page.post({ type: "time", t: 0 });
    for (const x of [-30.5, 30.5]) {
      const point = new THREE.Vector3(x, 0, 0).applyMatrix4(page.drawn.at(-1)!.viewProjection);
      expect(Math.abs(point.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(point.x)).toBeGreaterThan(0.75);
    }
  });

  it("frames a sprite as it faces the camera, with its centre and rotation", async () => {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ rotation: Math.PI / 2 }));
    sprite.scale.set(8, 2, 1);
    sprite.center.set(0, 0.5);
    sprite.position.set(3, 4, 5);
    const scene = new THREE.Scene().add(sprite);
    const page = await run(() => ({ camera: new THREE.OrthographicCamera(-4, 4, 2, -2, 0.1, 10), scene }));
    await page.post({ type: "time", t: 0 });
    for (const [name, , right, up] of VIEWS) {
      await page.post({ type: "camera", camera: name });
      // Turned a quarter about its left edge: 2 wide around the anchor, 8 up from it.
      const corners = [-1, 1].flatMap((x) =>
        [0, 8].map((y) =>
          new THREE.Vector3(3, 4, 5)
            .addScaledVector(new THREE.Vector3(...right), x)
            .addScaledVector(new THREE.Vector3(...up), y)
            .applyMatrix4(page.drawn.at(-1)!.viewProjection)
        )
      );
      expectFramed(corners);
    }
  });

  /** Balls in a row along x or z, each under a sprite that keeps its size on screen. */
  const constantLabels = (axis: "x" | "z", width: number, height: number) => {
    const scene = new THREE.Scene();
    const anchors = [-6, 0, 6].map((at) => {
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.3));
      const label = new THREE.Sprite(new THREE.SpriteMaterial({ sizeAttenuation: false }));
      ball.position[axis] = at;
      label.position[axis] = at;
      label.position.y = 0.48;
      label.scale.set(width, height, 1);
      scene.add(ball, label);
      return label.position;
    });
    return { scene, anchors };
  };

  for (const [width, height] of [
    [0.3, 0.075],
    [0.5, 0.125],
  ] as const) {
    it(`reserves room for sprites of a constant size, ${width} wide, at the edges`, async () => {
      for (const [name, axis] of [["front", "x"], ["side", "z"], ["top", "x"]] as const) {
        const { scene, anchors } = constantLabels(axis, width, height);
        const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
        camera.position.set(0, 3, 20);
        const page = await run(() => ({ camera, scene }));
        await page.post({ type: "camera", camera: name });
        await page.post({ type: "time", t: 0 });
        // Such a sprite covers its scale times the projection scale of the picture, at any distance.
        const [sx, sy] = [camera.projectionMatrix.elements[0]!, camera.projectionMatrix.elements[5]!];
        const corners = anchors.flatMap((anchor) => {
          const at = anchor.clone().applyMatrix4(page.drawn.at(-1)!.viewProjection);
          return [-1, 1].flatMap((x) =>
            [-1, 1].map((y) => new THREE.Vector3(at.x + (x * width * sx) / 2, at.y + (y * height * sy) / 2, at.z))
          );
        });
        expectFramed(corners);
      }
    });
  }

  it("does not let a constant-size sprite wider than the picture shrink the scene to nothing", async () => {
    const { scene, anchors } = constantLabels("x", 40, 10);
    const page = await run(() => ({ camera: new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100), scene }));
    await page.post({ type: "camera", camera: "front" });
    await page.post({ type: "time", t: 0 });
    const at = anchors[2]!.clone().applyMatrix4(page.drawn.at(-1)!.viewProjection);
    expect(at.x).toBeGreaterThan(0.3);
    expect(at.x).toBeLessThanOrEqual(1);
  });

  it("draws named views without fog, and leaves the scene's fog as it was", async () => {
    for (const fog of [new THREE.Fog(0, 10, 30), new THREE.FogExp2(0, 0.1)]) {
      const scene = new THREE.Scene().add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2)));
      scene.fog = fog;
      const seen: object[] = [];
      const page = await run(() => ({
        camera: new THREE.PerspectiveCamera(),
        scene,
        render: () => void seen.push({ ...scene.fog }),
      }));
      const own = { ...fog };
      await page.post({ type: "time", t: 0 });
      await page.post({ type: "camera", camera: "front" });
      await page.post({ type: "camera", camera: { position: [0, 0, 20], target: [0, 0, 0] } });
      expect(seen[1]).toMatchObject(fog instanceof THREE.FogExp2 ? { density: 0 } : { near: 1e9, far: 2e9 });
      expect([seen[0], seen[2], { ...fog }]).toEqual([own, own, own]);
    }
  });

  for (const [label, content] of [
    ["an empty scene", () => new THREE.Scene()],
    ["a single point", () => new THREE.Scene().add(new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3()])))],
  ] as const) {
    it(`still draws ${label}`, async () => {
      for (const make of Object.values(CAMERAS)) {
        const page = await run(() => ({ camera: make(), scene: content() }));
        await page.post({ type: "time", t: 0 });
        for (const [name] of VIEWS) {
          await page.post({ type: "camera", camera: name });
          const { viewProjection, position, zoom } = page.drawn.at(-1)!;
          expect([...viewProjection.elements, ...position, zoom].every(Number.isFinite)).toBe(true);
        }
        expect(page.drawn).toHaveLength(4);
      }
    });
  }
});

/** The page told to load assets; `fetched` maps each URL to what the server answers. */
async function loadAssets(declared: Record<string, string>, fetched: Record<string, Response>) {
  const sent: any[] = [];
  const window = { parent: { postMessage: (m: unknown) => sent.push(m) }, addEventListener() {}, devicePixelRatio: 1 };
  const document = {
    querySelector: (selector: string) =>
      selector.includes("aurora-scene-assets") ? { content: JSON.stringify(declared) } : null,
    createElement: () => ({}),
    body: { appendChild() {} },
    head: {
      appendChild(script: { src: string; onload(): void; onerror(): void }) {
        queueMicrotask(() => (script.src.endsWith("/redirect") ? script.onerror() : script.onload()));
      },
    },
  };
  class Renderer {
    debug = {};
    domElement = {};
    setPixelRatio() {}
    setSize() {}
    render() {}
  }
  let received: Record<string, string> | undefined;
  const scene = ({ assets }: { assets: Record<string, string> }) => {
    received = assets;
    return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() };
  };
  const load_ = async (url: string) => (url === "three" ? { ...THREE, WebGLRenderer: Renderer } : { default: scene });
  new Function("window", "document", "location", "load_", "requestAnimationFrame", "fetch", runtime)(
    window,
    document,
    { search: "?module=/scene/modules/s/a" },
    load_,
    () => {},
    async (url: string) => fetched[url] ?? new Response("", { status: 404 })
  );
  await Bun.sleep(20);
  return { received, sent };
}

describe("scene page assets", () => {
  it("hands the scene a blob: URL for each declared asset, holding its bytes", async () => {
    const { received, sent } = await loadAssets(
      { ship: "/a?token=1", sky: "/b?token=2" },
      { "/a?token=1": new Response("ship bytes"), "/b?token=2": new Response("sky bytes") }
    );
    expect(Object.keys(received!)).toEqual(["ship", "sky"]);
    expect(received!.ship).toStartWith("blob:");
    expect(await (await fetch(received!.sky!)).text()).toBe("sky bytes");
    expect(sent.map((m) => m.type)).toEqual(["ready"]);
  });

  it("gives an empty object when none are declared", async () => {
    expect((await loadAssets({}, {})).received).toEqual({});
  });

  it("names the missing asset and never runs the scene", async () => {
    const { received, sent } = await loadAssets({ ship: "/a", keel: "/gone" }, { "/a": new Response("x") });
    expect(received).toBeUndefined();
    expect(sent.map((m) => m.type)).toEqual(["error"]);
    expect(sent[0].message).toContain('"keel"');
    expect(sent[0].message).toContain("is missing");
  });

  it("says when an asset is there but could not be loaded", async () => {
    const { sent } = await loadAssets({ ship: "/a" }, { "/a": new Response("", { status: 500 }) });
    expect(sent[0].message).toContain('"ship" could not be loaded (HTTP 500)');
  });
});
