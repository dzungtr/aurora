// The viewer's camera over a scene (spec #132, D12): orbit and zoom about the
// pivot the scene page reports. Pure; the page applies the result.

type Vec3 = [number, number, number];

/** The `view` of the scene page's `drawn` message (lib/scenePageRuntime.js). */
export interface SceneView {
  position: Vec3;
  target: Vec3;
  /** The axis to orbit around. */
  up: Vec3;
  /** The top of the picture: keeps roll, and the heading when looking along `up`. */
  screenUp: Vec3;
  zoom: number;
  orthographic: boolean;
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const sub = (a: Vec3, b: Vec3): Vec3 => add(a, scale(b, -1));
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vec3): Vec3 => scale(a, 1 / (Math.hypot(...a) || 1));

const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const isVec3 = (value: unknown) => Array.isArray(value) && value.length === 3 && value.every(finite);

/** The scene shares its page's window, so what arrives as a view may be anything. */
export function readSceneView(value: unknown): SceneView | null {
  const view = value as SceneView | null | undefined;
  const valid =
    !!view &&
    [view.position, view.target, view.up, view.screenUp].every(isVec3) &&
    finite(view.zoom) &&
    view.zoom > 0 &&
    typeof view.orthographic === "boolean";
  return valid ? view : null;
}

/** Rotate `v` about the unit vector `axis`. */
function rotate(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const turned = add(scale(v, Math.cos(angle)), scale(cross(axis, v), Math.sin(angle)));
  return add(turned, scale(axis, dot(axis, v) * (1 - Math.cos(angle))));
}

/**
 * Turn about the target: `azimuth` around the up axis, `polar` down from it, in
 * radians. Position and screenUp turn together, so a small turn is always a
 * small change to the picture.
 */
export function orbit(view: SceneView, azimuth: number, polar: number): SceneView {
  const up = unit(view.up);
  const offset = sub(view.position, view.target);
  const from = Math.acos(Math.max(-1, Math.min(1, dot(unit(offset), up))));
  const tilt = Math.min(Math.PI, Math.max(0, from + polar)) - from;
  // The axis to tilt about is level and square to the view. Looking along up,
  // only the top of the picture says where that is.
  let side = cross(up, unit(offset));
  if (Math.hypot(...side) < 1e-6) side = cross(up, scale(view.screenUp, dot(offset, up) > 0 ? -1 : 1));
  side = unit(side);
  const turn = (v: Vec3) => rotate(rotate(v, side, tilt), up, azimuth);
  return { ...view, position: add(view.target, turn(offset)), screenUp: turn(view.screenUp) };
}

/** `factor` below 1 moves closer. */
export function zoom(view: SceneView, factor: number): SceneView {
  // Distance does not change what an orthographic camera shows.
  if (view.orthographic) return { ...view, zoom: view.zoom / factor };
  return { ...view, position: add(view.target, scale(sub(view.position, view.target), factor)) };
}
