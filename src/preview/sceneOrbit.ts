// The viewer's camera over a scene (spec #132, D12): orbit and zoom about the
// pivot the scene page reports. Pure; the page applies the result.

type Vec3 = [number, number, number];

/** The `view` of the scene page's `drawn` message (lib/scenePageRuntime.js). */
export interface SceneView {
  position: Vec3;
  target: Vec3;
  up: Vec3;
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

/** How close to straight up or down the camera may get, in radians. */
const POLE = 1e-4;

/** Turn about the target: `azimuth` around the up axis, `polar` down from it, in radians. */
export function orbit(view: SceneView, azimuth: number, polar: number): SceneView {
  const up = unit(view.up);
  const offset = sub(view.position, view.target);
  const radius = Math.hypot(...offset);
  const height = dot(offset, up);
  const angle = Math.min(Math.PI - POLE, Math.max(POLE, Math.acos(height / (radius || 1)) + polar));
  // The horizontal direction; any one will do when looking straight along up.
  let level = sub(offset, scale(up, height));
  if (Math.hypot(...level) < radius * 1e-6) level = cross(up, Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  level = unit(level);
  level = add(scale(level, Math.cos(azimuth)), scale(cross(up, level), Math.sin(azimuth)));
  const turned = add(scale(up, Math.cos(angle)), scale(level, Math.sin(angle)));
  return { ...view, position: add(view.target, scale(turned, radius)) };
}

/** `factor` below 1 moves closer. */
export function zoom(view: SceneView, factor: number): SceneView {
  // Distance does not change what an orthographic camera shows.
  if (view.orthographic) return { ...view, zoom: view.zoom / factor };
  return { ...view, position: add(view.target, scale(sub(view.position, view.target), factor)) };
}
