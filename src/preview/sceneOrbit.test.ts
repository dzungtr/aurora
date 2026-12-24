import { describe, expect, test } from "bun:test";
import { orbit, zoom, type SceneView } from "./sceneOrbit";

const view: SceneView = { position: [0, 0, 10], target: [0, 0, 0], up: [0, 1, 0], zoom: 1, orthographic: false };
const near = (actual: number[], expected: number[]) => actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!));

describe("orbit", () => {
  test("circles the target about the camera's up axis, keeping the distance", () => {
    near(orbit(view, Math.PI / 2, 0).position, [10, 0, 0]);
    near(orbit({ ...view, position: [10, 0, 0], up: [0, 0, 1] }, Math.PI / 2, 0).position, [0, 10, 0]);
  });

  test("stops short of the poles", () => {
    const [x, y, z] = orbit(view, 0, -10).position;
    expect(y).toBeCloseTo(10);
    expect(Math.hypot(x, z)).toBeGreaterThan(0);
  });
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
