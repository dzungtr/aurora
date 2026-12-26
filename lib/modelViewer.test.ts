// The built-in model viewer (spec #149, D6, D13), run with Three's real loaders.
// Lighting needs a GPU and is covered by the real browser test.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
// @ts-expect-error three ships no types
import * as THREE from "three";
import { modelViewerSource } from "./modelViewerSource";
import { asciiStl, binaryStl, glb, obj, ply } from "./tinyAssets";

// The server imports this file as text, and Bun keeps one module per path: the
// query makes this import a module of its own.
const { viewer } = await import("./modelViewer.js?run" as string);

const BYTES = { glb: glb(), stl: binaryStl(), obj: obj(), ply: ply() };

// Three's loaders report progress with a browser event Bun has no global for.
const saved = globalThis.ProgressEvent;
beforeAll(() => {
  globalThis.ProgressEvent ??= class extends Event {} as unknown as typeof ProgressEvent;
});
afterAll(() => {
  globalThis.ProgressEvent = saved;
});

async function view(format: keyof typeof BYTES, up: "y" | "z", bytes: Uint8Array = BYTES[format], aspect = 2) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
  const handle = await viewer(format, up)({ renderer: {}, width: 400 * aspect, height: 400, assets: { model: url } });
  handle.update(0);
  handle.scene.updateMatrixWorld(true);
  handle.camera.updateMatrixWorld(true);
  return handle;
}

const meshes = (scene: any) => {
  const out: any[] = [];
  scene.traverse((o: any) => o.geometry && out.push(o));
  return out;
};
const sizeOf = (scene: any) => {
  const box = new THREE.Box3();
  for (const mesh of meshes(scene)) box.expandByObject(mesh);
  return box.getSize(new THREE.Vector3()).toArray().map((v: number) => Math.round(v * 100) / 100);
};

/** Every corner of the model's box must be inside the picture. */
function inView({ scene, camera }: any) {
  const box = new THREE.Box3();
  for (const mesh of meshes(scene)) box.expandByObject(mesh);
  for (let i = 0; i < 8; i++) {
    const corner = new THREE.Vector3(
      (i & 1 ? box.max : box.min).x,
      (i & 2 ? box.max : box.min).y,
      (i & 4 ? box.max : box.min).z
    ).project(camera);
    for (const value of corner.toArray()) expect(Math.abs(value)).toBeLessThanOrEqual(1);
  }
}

describe("model viewer", () => {
  it("is served as a module whose default export views that format", () => {
    expect(modelViewerSource("ply", "z")).toEndWith('export default viewer("ply", "z");\n');
  });

  for (const format of ["glb", "stl", "obj", "ply"] as const) {
    it(`shows a whole .${format}, turned by up`, async () => {
      expect(sizeOf((await view(format, "y")).scene)).toEqual([1, 1, 3]);
      const upright = await view(format, "z");
      expect(sizeOf(upright.scene)).toEqual([1, 3, 1]);
      inView(upright);
      inView(await view(format, "z", BYTES[format], 0.3));
    });
  }

  it("shows an ASCII .stl", async () => {
    inView(await view("stl", "y", asciiStl()));
  });

  it("gives .stl, .obj and .ply a neutral grey material", async () => {
    for (const format of ["stl", "obj", "ply"] as const) {
      const [mesh] = meshes((await view(format, "y")).scene);
      const { r, g, b } = mesh.material.color;
      expect(r).toBe(g);
      expect(g).toBe(b);
      expect(r).toBeLessThan(1);
    }
  });

  it("keeps a .glb's own material", async () => {
    const [mesh] = meshes((await view("glb", "y")).scene);
    expect(mesh.material.isMeshBasicMaterial).toBe(true);
  });

  it("shows a .ply without faces as points", async () => {
    const cloud = Buffer.from(
      "ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n1 1 1\n"
    );
    const handle = await view("ply", "y", cloud);
    expect(meshes(handle.scene)[0].isPoints).toBe(true);
    inView(handle);
  });
});
