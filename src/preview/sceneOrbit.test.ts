import { describe, expect, test } from "bun:test";
import { orbit, readSceneView, zoom, type SceneView } from "./sceneOrbit";

const view: SceneView = { position: [0, 0, 10], target: [0, 0, 0], up: [0, 1, 0], screenUp: [0, 1, 0], zoom: 1, orthographic: false };
const near = (actual: number[], expected: number[]) => actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!));

describe("orbit", () => {
  test("circles the target about the camera's up axis, keeping the distance", () => {
    near(orbit(view, Math.PI / 2, 0).position, [10, 0, 0]);
    near(orbit({ ...view, position: [10, 0, 0], up: [0, 0, 1], screenUp: [0, 0, 1] }, Math.PI / 2, 0).position, [0, 10, 0]);
  });

  test("stops at the poles, the right way up", () => {
    const top = orbit(view, 0, -10);
    near(top.position, [0, 10, 0]);
    near(top.screenUp, [0, 0, -1]);
  });

  // Straight down or up the axis, only screenUp says which way the picture faces.
  for (const [name, height, screenUp] of [
    ["down", 10, [0, 0, -1]],
    ["down, turned", 10, [1, 0, 0]],
    ["up", -10, [0, 0, 1]],
  ] as const) {
    test(`barely moves the picture of a camera looking straight ${name}`, () => {
      const from: SceneView = { ...view, position: [0, height, 0], screenUp: [...screenUp] };
      for (const [azimuth, polar] of [[1e-4, 0], [-1e-4, 0], [0, 1e-4], [0, -1e-4]] as const) {
        const next = orbit(from, azimuth, polar);
        next.position.forEach((v, i) => expect(v).toBeCloseTo(from.position[i]!, 2));
        next.screenUp.forEach((v, i) => expect(v).toBeCloseTo(screenUp[i]!, 3));
      }
    });
  }
});

describe("zoom", () => {
  test("moves a perspective camera towards the target", () => {
    near(zoom(view, 0.5).position, [0, 0, 5]);
  });

  test("leaves an orthographic camera in place and scales its zoom", () => {
    const zoomed = zoom({ ...view, orthographic: true }, 0.5);
    expect(zoomed.zoom).toBe(2);
    near(zoomed.position, view.position);
  });
});

describe("readSceneView", () => {
  test("accepts a well-formed view", () => {
    expect(readSceneView(view)).toEqual(view);
  });

  test("rejects anything that is not finite numbers of the right shape", () => {
    const bad = [
      undefined,
      null,
      {},
      { ...view, position: [0, 0] },
      { ...view, target: [0, 0, NaN] },
      { ...view, up: "up" },
      { ...view, screenUp: undefined },
      { ...view, position: [0, 0, "1"] },
      { ...view, zoom: 0 },
      { ...view, zoom: Infinity },
      { ...view, orthographic: "no" },
    ];
    for (const value of bad) expect(readSceneView(value)).toBeNull();
  });
});
