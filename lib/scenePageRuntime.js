// Runs inside the sandboxed scene page. Aurora owns the renderer and the clock:
// nothing is drawn until the host asks for a time.
//
// Which scene: the page's `module` query parameter, plus the token in the page's
// aurora-scene-token <meta> when the server put one there.
// Which assets: the aurora-scene-assets <meta>, a JSON object of name to URL.
// Each is fetched before the scene's function runs, which receives them as
// `assets`: name to blob: URL. A URL that answers 404 is an asset that is gone,
// and the error names it.
// Every message is { aurora: "scene", type, ... }, exchanged with window.parent
// (which is the page itself when it is loaded top-level).
//
// Host to page, accepted at any time, the latest of each wins:
//   size   { width, height }  CSS pixels; until sent, the page follows its window
//   time   { t }              seconds; draws that moment
//   camera { camera }         { position: [x,y,z], target: [x,y,z], up?, zoom? }
//                             in world coordinates, "front", "side" or "top",
//                             or null for the scene's own; up is the top of the
//                             picture (default: the camera's up); applied after
//                             update(t), before rendering. A named view is
//                             fitted to what is visible at t and drawn without
//                             the scene's fog
// Page to host:
//   ready  { duration }       seconds, or null for a static scene
//   drawn  { t, view }        the canvas now shows t; view is the scene's own
//                             camera at t, override or not: { position, target,
//                             up, screenUp, zoom, orthographic }; up is the
//                             axis to orbit around, screenUp the top of the
//                             picture
//   error  { message, t? }    t is absent while loading; the page stops drawing
//   unsupported               this browser does not block the scene's network
//                             access; no scene code was loaded

const send = (message) => window.parent.postMessage({ aurora: "scene", ...message }, "*");

let size = null;
let time = null;
let camera = null;
let renderer = null;
let THREE = null;
let centre = null; // of the scene's bounding box, measured once per build
let factory = null;
let handle = null;
let applied = null; // the size the scene was last built or resized for
let assets = {}; // name to blob: URL
let failed = false;
let drawing = false;
let requested = false;

function fail(error, t) {
  if (failed) return;
  failed = true;
  send({ type: "error", message: String(error?.message ?? error), ...(typeof t === "number" ? { t } : {}) });
}

window.addEventListener("error", (event) => fail(event.error ?? event.message, time ?? undefined));
window.addEventListener("unhandledrejection", (event) => fail(event.reason, time ?? undefined));

window.addEventListener("message", (event) => {
  const message = event.data;
  if (event.source !== window.parent || message?.aurora !== "scene") return;
  if (message.type === "size") size = { width: message.width, height: message.height };
  else if (message.type === "time") time = message.t;
  else if (message.type === "camera") camera = message.camera;
  else return;
  requestDraw();
});

window.addEventListener("resize", () => requestDraw());

// For each named view: where it looks from, and the top of its picture.
const VIEWS = {
  front: { from: [0, 0, 1], up: [0, 1, 0] },
  side: { from: [1, 0, 0], up: [0, 1, 0] },
  top: { from: [0, 1, 0], up: [0, 0, -1] },
};
const MARGIN = 1.1; // room around the scene in a named view
// The most a constant-size sprite may take from each side of a named view, as a
// share of half the picture: one wider than the picture can never fit.
const MAX_RESERVE = 0.5;

const currentSize = () => size ?? { width: window.innerWidth || 1, height: window.innerHeight || 1 };

async function build() {
  const { width, height } = currentSize();
  renderer.setSize(width, height);
  handle = await factory({ renderer, width, height, assets: { ...assets } });
  if (!handle?.scene || !handle?.camera) throw new Error("The default export must return { scene, camera }.");
  applied = { width, height };
  centre = null;
}

async function resize() {
  const { width, height } = currentSize();
  if (width === applied.width && height === applied.height) return;
  // A custom render() or a non-perspective camera has sizes only the scene
  // knows about (render targets, frustum), so the scene is built again.
  if (handle.render || !handle.camera.isPerspectiveCamera) return build();
  renderer.setSize(width, height);
  handle.camera.aspect = width / height;
  handle.camera.updateProjectionMatrix();
  applied = { width, height };
}

// The camera as the scene posed it. A camera has no target, so the pivot is the
// point on its view ray abreast of the scene's centre: looking at it from the
// same position with screenUp on top changes nothing on screen.
function sceneView(view) {
  const position = view.getWorldPosition(new THREE.Vector3());
  const direction = view.getWorldDirection(new THREE.Vector3());
  if (!centre) {
    const box = new THREE.Box3().setFromObject(handle.scene);
    centre = box.getCenter(new THREE.Vector3());
    if (box.isEmpty() || !Number.isFinite(centre.length())) centre.set(0, 0, 0);
  }
  const toCentre = centre.clone().sub(position);
  let distance = toCentre.dot(direction);
  if (!(distance > 1e-3)) distance = toCentre.length() || 1;
  return {
    position: position.toArray(),
    target: position.clone().addScaledVector(direction, distance).toArray(),
    up: view.up.toArray(),
    screenUp: new THREE.Vector3(0, 1, 0).applyQuaternion(view.getWorldQuaternion(new THREE.Quaternion())).toArray(),
    zoom: view.zoom ?? 1,
    orthographic: !!view.isOrthographicCamera,
  };
}

// The box around everything visible. What rides on the camera is left out,
// since it moves with it. A sprite turns to face the camera, so it is measured
// in the picture's own right and up. Under a perspective camera, one without
// size attenuation covers the same part of the picture at any distance: only its
// anchor is in the box, and it is listed with the reach of its corners.
function bounds(view, right, up) {
  const box = new THREE.Box3();
  const part = new THREE.Box3();
  const constant = [];
  handle.scene.updateMatrixWorld();
  handle.scene.traverseVisible((object) => {
    if (!object.geometry) return;
    for (let node = object; node; node = node.parent) if (node === view) return;
    if (object.isSprite) {
      const corners = spriteCorners(object, right, up).filter((corner) => corner.toArray().every(Number.isFinite));
      if (view.isPerspectiveCamera && object.material.sizeAttenuation === false) {
        const anchor = new THREE.Vector3().setFromMatrixPosition(object.matrixWorld);
        if (!anchor.toArray().every(Number.isFinite)) return;
        box.expandByPoint(anchor);
        const reach = corners.map((corner) => {
          corner.sub(anchor);
          return [corner.dot(right), corner.dot(up)];
        });
        constant.push({ anchor, reach });
      } else {
        for (const corner of corners) box.expandByPoint(corner);
      }
      return;
    }
    // Instanced and skinned meshes have bounds of their own.
    const own = object.boundingBox !== undefined ? object : object.geometry;
    own.computeBoundingBox();
    part.copy(own.boundingBox).applyMatrix4(object.matrixWorld);
    if (!part.isEmpty() && [...part.min.toArray(), ...part.max.toArray()].every(Number.isFinite)) box.union(part);
  });
  // Nothing to frame, or a single point: look at a small space around it.
  if (box.isEmpty()) box.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  else if (box.min.equals(box.max)) box.expandByScalar(1);
  return { box, constant };
}

/** Where a sprite's corners are drawn, placed as Three's sprite shader places them. */
function spriteCorners(sprite, right, up) {
  const anchor = new THREE.Vector3().setFromMatrixPosition(sprite.matrixWorld);
  const scale = new THREE.Vector3().setFromMatrixScale(sprite.matrixWorld);
  const angle = sprite.material.rotation ?? 0;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  return [0, 1, 2, 3].map((i) => {
    const x = ((i & 1) - sprite.center.x) * scale.x;
    const y = ((i >> 1) - sprite.center.y) * scale.y;
    return anchor.clone().addScaledVector(right, cos * x - sin * y).addScaledVector(up, sin * x + cos * y);
  });
}

/** The pose that puts the whole scene in the named view's picture. */
function fit(view, name) {
  const back = new THREE.Vector3(...VIEWS[name].from);
  const up = new THREE.Vector3(...VIEWS[name].up);
  const right = up.clone().cross(back);
  const { box, constant } = bounds(view, right, up);
  const centre = box.getCenter(new THREE.Vector3());
  const radius = box.getSize(new THREE.Vector3()).length() / 2;
  // The box's corners as [right, up, towards the camera] from its centre.
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const corner = new THREE.Vector3(
      (i & 1 ? box.max : box.min).x,
      (i & 2 ? box.max : box.min).y,
      (i & 4 ? box.max : box.min).z
    ).sub(centre);
    return [corner.dot(right), corner.dot(up), corner.dot(back)];
  });
  const widest = (axis) => Math.max(...corners.map((c) => Math.abs(c[axis])), radius / 10);
  // Read from the projection, so that it is what the scene's camera really shows.
  const m = view.projectionMatrix.elements;
  const scaleX = Math.abs(m[0]) || 1;
  const scaleY = Math.abs(m[5]) || 1;
  const position = centre.clone();
  let distance = Math.max(...corners.map((c) => c[2])) + radius;
  let zoom;
  if (view.isPerspectiveCamera) {
    distance = Math.max(
      ...corners.map(([x, y, z]) => z + Math.max(MARGIN * Math.abs(x) * scaleX, MARGIN * Math.abs(y) * scaleY, radius / 10))
    );
    // Moving back brings an anchor towards the centre but leaves its sprite the
    // same size, so the reach towards the edge comes out of the room there.
    const needed = (at, reach, scale) =>
      (Math.abs(at) * scale) / (1 / MARGIN - Math.min(MAX_RESERVE, Math.max(0, Math.sign(at) * reach * scale)));
    for (const { anchor, reach } of constant) {
      const offset = anchor.clone().sub(centre);
      const [x, y, z] = [offset.dot(right), offset.dot(up), offset.dot(back)];
      for (const [dx, dy] of reach) {
        distance = Math.max(distance, z + Math.max(needed(x, dx, scaleX), needed(y, dy, scaleY)));
      }
    }
  } else if (view.isOrthographicCamera) {
    // Distance changes nothing here, only zoom does. A frustum off to one side
    // of its camera has the camera moved the other way.
    zoom = (view.zoom * Math.min(1 / (scaleX * widest(0)), 1 / (scaleY * widest(1)))) / MARGIN;
    position.addScaledVector(right, m[12] / m[0]).addScaledVector(up, m[13] / m[5]);
  }
  const depths = corners.map((c) => distance - c[2]);
  return {
    position: position.addScaledVector(back, distance).toArray(),
    target: position.clone().addScaledVector(back, -distance).toArray(),
    up: up.toArray(),
    zoom,
    // Only ever widened: the scene's clipping planes are part of its look.
    near: view.near === undefined ? undefined : Math.min(view.near, Math.min(...depths) * 0.9),
    far: view.far === undefined ? undefined : Math.max(view.far, Math.max(...depths) * 1.1),
  };
}

const LENS = ["zoom", "near", "far"];

function override(view, pose) {
  view.position.set(...pose.position);
  view.parent?.worldToLocal(view.position);
  // lookAt takes the top of the picture from camera.up, which stays the scene's.
  const up = view.up.clone();
  if (pose.up) view.up.set(...pose.up);
  view.lookAt(...pose.target);
  view.up.copy(up);
  const changed = LENS.filter((key) => pose[key] !== undefined && pose[key] !== view[key]);
  for (const key of changed) view[key] = pose[key];
  if (changed.length) view.updateProjectionMatrix?.();
  view.updateMatrixWorld();
}

/** Returns a function that puts the camera back as it is now. */
function saved(view) {
  const position = view.position.clone();
  const quaternion = view.quaternion.clone();
  const lens = LENS.filter((key) => view[key] !== undefined).map((key) => [key, view[key]]);
  const projection = view.projectionMatrix.clone();
  const inverse = view.projectionMatrixInverse.clone();
  return () => {
    view.position.copy(position);
    view.quaternion.copy(quaternion);
    for (const [key, value] of lens) view[key] = value;
    view.projectionMatrix.copy(projection);
    view.projectionMatrixInverse.copy(inverse);
  };
}

// Fog fades by distance, and a named view can stand far further back than the
// scene's camera. It is pushed out of reach instead of removed, so a render()
// that reads scene.fog keeps working.
const NO_FOG = { near: 1e9, far: 2e9, density: 0 };

/** Returns a function that brings the fog back. */
function clearFog(fog) {
  const own = Object.keys(NO_FOG).filter((key) => fog?.[key] !== undefined).map((key) => [key, fog[key]]);
  for (const [key] of own) fog[key] = NO_FOG[key];
  return () => {
    for (const [key, value] of own) fog[key] = value;
  };
}

/** Draws t and returns the scene's own view of it. */
function render(t) {
  handle.update?.(t);
  const view = handle.camera;
  const posed = sceneView(view);
  // The override is undone after rendering, so clearing it returns to the
  // scene's camera even if update(t) never moves that camera.
  const restore = camera && saved(view);
  if (restore) override(view, typeof camera === "string" ? fit(view, camera) : camera);
  const restoreFog = typeof camera === "string" ? clearFog(handle.scene.fog) : null;
  if (handle.render) handle.render();
  else renderer.render(handle.scene, view);
  restoreFog?.();
  restore?.();
  return posed;
}

function requestDraw() {
  if (requested) return;
  requested = true;
  requestAnimationFrame(draw);
}

async function draw() {
  requested = false;
  if (!handle || failed || time === null) return;
  if (drawing) return requestDraw();
  drawing = true;
  const t = time;
  try {
    await resize();
    const view = render(t);
    if (!failed) send({ type: "drawn", t, view });
  } catch (error) {
    fail(error, t);
  } finally {
    drawing = false;
  }
}

/** Fetches every declared asset; the scene never runs with one missing. */
async function fetchAssets() {
  const declared = JSON.parse(document.querySelector('meta[name="aurora-scene-assets"]')?.content || "{}");
  const entries = Object.entries(declared).map(async ([name, url]) => {
    const response = await fetch(url);
    if (response.status === 404) {
      throw new Error(`The asset "${name}" is missing: it was deleted, or replaced by something a scene cannot use.`);
    }
    if (!response.ok) throw new Error(`The asset "${name}" could not be loaded (HTTP ${response.status}).`);
    return [name, URL.createObjectURL(await response.blob())];
  });
  return Object.fromEntries(await Promise.all(entries));
}

async function load() {
  let url = new URLSearchParams(location.search).get("module");
  const token = document.querySelector('meta[name="aurora-scene-token"]')?.content;
  if (token) url += `${url.includes("?") ? "&" : "?"}token=${token}`;
  // Asked for first: each asset's token expires, as the module's does.
  const fetching = fetchAssets();
  fetching.catch(() => {}); // reported where it is awaited
  THREE = await import("three");
  const module = await import(url);
  const duration = module.duration ?? null;
  if (duration !== null && !(Number.isFinite(duration) && duration > 0)) {
    throw new Error("duration must be a positive number of seconds; omit it for a static scene.");
  }
  if (typeof module.default !== "function") throw new Error("The default export must be a function.");
  factory = module.default;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
    const log = gl.getShaderInfoLog(fragment) || gl.getShaderInfoLog(vertex) || gl.getProgramInfoLog(program);
    fail(`Shader failed to compile: ${log}`, time ?? undefined);
  };
  document.body.appendChild(renderer.domElement);
  assets = await fetching;
  await build();
  if (failed) return;
  send({ type: "ready", duration });
  requestDraw();
}

const loads = (src) =>
  new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });

// Before any scene code: Connection-Allowlist blocks redirects, CSP does not.
// A browser that follows this one is not enforcing the block, whatever it
// calls itself, so nothing is loaded.
async function start() {
  const blocked = (await loads("/scene/probe/target")) && !(await loads("/scene/probe/redirect"));
  if (blocked) await load();
  else send({ type: "unsupported" });
}

start().catch((error) => fail(error));
