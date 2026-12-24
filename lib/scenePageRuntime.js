// Runs inside the sandboxed scene page. Aurora owns the renderer and the clock:
// nothing is drawn until the host asks for a time.
//
// Which scene: the page's `module` query parameter, plus the token in the page's
// aurora-scene-token <meta> when the server put one there.
// Every message is { aurora: "scene", type, ... }, exchanged with window.parent
// (which is the page itself when it is loaded top-level).
//
// Host to page, accepted at any time, the latest of each wins:
//   size   { width, height }  CSS pixels; until sent, the page follows its window
//   time   { t }              seconds; draws that moment
//   camera { camera }         { position: [x,y,z], target: [x,y,z], up?, zoom? }
//                             in world coordinates, or null for the scene's own;
//                             up is the top of the picture (default: the
//                             camera's up); applied after update(t), before
//                             rendering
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

const currentSize = () => size ?? { width: window.innerWidth || 1, height: window.innerHeight || 1 };

async function build() {
  const { width, height } = currentSize();
  renderer.setSize(width, height);
  handle = await factory({ renderer, width, height });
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

function override(view) {
  view.position.set(...camera.position);
  view.parent?.worldToLocal(view.position);
  // lookAt takes the top of the picture from camera.up, which stays the scene's.
  const up = view.up.clone();
  if (camera.up) view.up.set(...camera.up);
  view.lookAt(...camera.target);
  view.up.copy(up);
  if (camera.zoom !== undefined) {
    view.zoom = camera.zoom;
    view.updateProjectionMatrix();
  }
  view.updateMatrixWorld();
}

/** Draws t and returns the scene's own view of it. */
function render(t) {
  handle.update?.(t);
  const view = handle.camera;
  const posed = sceneView(view);
  // The override is undone after rendering, so clearing it returns to the
  // scene's camera even if update(t) never moves that camera.
  const own = camera && { position: view.position.clone(), quaternion: view.quaternion.clone(), zoom: view.zoom };
  if (own) override(view);
  if (handle.render) handle.render();
  else renderer.render(handle.scene, view);
  if (own) {
    view.position.copy(own.position);
    view.quaternion.copy(own.quaternion);
    if (camera.zoom !== undefined) {
      view.zoom = own.zoom;
      view.updateProjectionMatrix();
    }
  }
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

async function load() {
  let url = new URLSearchParams(location.search).get("module");
  const token = document.querySelector('meta[name="aurora-scene-token"]')?.content;
  if (token) url += `${url.includes("?") ? "&" : "?"}token=${token}`;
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
