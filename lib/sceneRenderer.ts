/**
 * Scene renderer (spec #132, D4, D8, D9): stills and runtime errors from a
 * headless browser. It loads the same Scene page viewers see and answers every
 * request that page makes from this process, so the browser needs no route to
 * aurora or to anywhere else. Nothing is stored.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Browser, BrowserContext, Page } from "puppeteer-core";
import { CDP_MAX_MESSAGE_BYTES, CDP_MAX_TOTAL_BYTES, openCdpTransport, type CdpLimit } from "./cdpTransport";
import { SCENE_ASSET_PREFIX, SCENE_LIB_PREFIX, SCENE_MODULE_PREFIX, SCENE_PAGE_PATH, scenePagePath } from "./routePaths";
import { SCENE_MIN_CHROMIUM } from "./sceneBrowser";
import { sceneAssetHeaders, scenePageHeaders, scenePageHtml, sceneProbeResponse } from "./scenePage";
import { threeLibraryFile } from "./threeLibrary";

export const SCENE_RENDER_LIMIT_MS = 20_000;
export const SCENE_RENDER_MAX_TIMES = 6;
export const SCENE_RENDER_MAX_SIZE = 1280;
// Scene code can post any number of messages of any size, so what is kept is bounded.
const ERROR_MESSAGE_CAP = 2000;
const QUEUE_CAP = 100;
const REPORTED_ERRORS_CAP = 20;
// A forwarded message at its largest, every character escaped, fits well inside.
const BINDING_PAYLOAD_CAP = 16_384;

type Vec3 = [number, number, number];

/** "scene" is the scene's own camera; the other views are fitted to the scene by the page. */
export type SceneCamera = "scene" | "front" | "side" | "top" | { position: Vec3; target: Vec3 };

export interface RenderRequest {
  /** Seconds; left out, start, middle and near end, or 0 for a static scene */
  times?: number[];
  /** Left out, "scene" */
  camera?: SceneCamera;
  width: number;
  height: number;
  /** Reads the files the code loads as `assets`; called once, when the render's turn starts */
  assets?: () => Promise<RenderAssets>;
}

/** By name; null is one that is gone */
export type RenderAssets = Record<string, RenderAsset | null>;

export interface RenderAsset {
  mime: string;
  bytes: Uint8Array;
}

export interface RenderError {
  /** Absent for errors while loading */
  t?: number;
  message: string;
}

export interface RenderResult {
  status: "ok" | "error" | "timeout";
  /** `png` is base64 */
  stills: { t: number; png: string }[];
  errors: RenderError[];
}

export type SceneRenderer = (code: string, request: RenderRequest) => Promise<RenderResult>;

/** The browser's fault, never the scene's. */
export class BrowserUnavailableError extends Error {}
export class RendererBusyError extends Error {}
export class InvalidTimesError extends Error {}

const MIB = 1024 * 1024;
const LIMIT_CAUSES: Record<CdpLimit, string> = {
  message:
    `it sent a message over ${CDP_MAX_MESSAGE_BYTES / MIB} MiB, most often an image or other resource loaded ` +
    "from a data: URL, or a very large thrown error",
  total:
    `it sent more than ${CDP_MAX_TOTAL_BYTES / MIB} MiB in total, from very large or very many URLs (including ` +
    "data: URLs), frame names or thrown errors",
};

const connectionLost = (limit?: CdpLimit) =>
  new BrowserUnavailableError(
    limit
      ? "The connection to the rendering browser was lost during the render, so nothing was returned: the scene " +
        `made the browser send too much, as ${LIMIT_CAUSES[limit]}. Load large images with THREE.CanvasTexture ` +
        "or a blob: URL instead of a data: URL."
      : "The connection to the rendering browser was lost during the render, so nothing was returned. Ask the " +
        "human to check the browser service."
  );

const unreachable = () =>
  new BrowserUnavailableError(
    "The rendering browser is unreachable, so the scene was not rendered. This says nothing about the scene: " +
      "ask the human to check the browser service at AURORA_BROWSER_URL."
  );

/** The URL from AURORA_BROWSER_URL, or undefined when rendering is off. */
export function loadBrowserUrl(env: Record<string, string | undefined>): string | undefined {
  const value = env.AURORA_BROWSER_URL?.trim();
  if (!value) return undefined;
  if (URL.canParse(value) && new URL(value).protocol === "http:") return value;
  console.error("AURORA_BROWSER_URL must be an http:// URL; render_scene is disabled");
  return undefined;
}

export function resolveTimes(times: number[] | undefined, duration: number | null): number[] {
  if (duration === null) return times ?? [0];
  if (!times) return [0, duration / 2, duration * 0.95].map((t) => Number(t.toFixed(3)));
  const outside = times.filter((t) => t > duration);
  if (outside.length > 0) {
    throw new InvalidTimesError(`times must be from 0 to ${duration} s, the scene's duration; got ${outside.join(", ")}.`);
  }
  return times;
}

/** An origin that cannot resolve: the scene page's requests to it are answered here. */
export const SCENE_RENDER_ORIGIN = "https://scene.aurora.invalid";
const MODULE_PATH = `${SCENE_MODULE_PREFIX}/render`;

const script = (source: string, allowOrigin: "*" | "null") =>
  new Response(source, {
    headers: { "content-type": "text/javascript; charset=utf-8", "access-control-allow-origin": allowOrigin },
  });

const assetPath = (name: string) => `${SCENE_ASSET_PREFIX}/render/${encodeURIComponent(name)}`;

/**
 * What the rendering browser gets for a URL; null means the request is refused.
 * `served` holds the assets one page has had. Each is answered once, as every
 * answer copies the whole file and scene code can ask without limit.
 */
export async function sceneFile(
  url: string,
  code: string,
  assets?: RenderAssets,
  served = new Set<string>()
): Promise<Response | null> {
  const { origin, pathname } = new URL(url);
  if (origin !== SCENE_RENDER_ORIGIN) return null;
  if (pathname === SCENE_PAGE_PATH) {
    const urls =
      assets && Object.fromEntries(Object.keys(assets).map((name) => [name, SCENE_RENDER_ORIGIN + assetPath(name)]));
    return new Response(scenePageHtml(undefined, urls), { headers: scenePageHeaders([SCENE_RENDER_ORIGIN]) });
  }
  const asked = Object.entries(assets ?? {}).find(([name]) => assetPath(name) === pathname);
  if (asked) {
    const [name, file] = asked;
    if (served.has(name)) return null;
    served.add(name);
    if (!file) return new Response(null, { status: 404, headers: sceneAssetHeaders() });
    return new Response(new Uint8Array(file.bytes), { headers: sceneAssetHeaders(file.mime) });
  }
  if (pathname === MODULE_PATH) return script(code, "null");
  if (pathname.startsWith(SCENE_LIB_PREFIX)) {
    const source = threeLibraryFile(pathname.slice(SCENE_LIB_PREFIX.length));
    return source === null ? null : script(source, "*");
  }
  return sceneProbeResponse(pathname);
}

/** Chrome refuses a debugging request addressed to a hostname, so it is resolved on every connection. */
export async function connectBrowser(browserUrl: string, onDrop?: (limit: CdpLimit) => void): Promise<Browser> {
  const url = new URL(browserUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!isIP(host)) {
    const { address, family } = await lookup(host, { family: 4 }).catch(() => lookup(host));
    url.hostname = family === 6 ? `[${address}]` : address;
  }
  const { default: puppeteer } = await import("puppeteer-core");
  const version = await fetch(`${url.origin}/json/version`, { signal: AbortSignal.timeout(SCENE_RENDER_LIMIT_MS) });
  const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl: string };
  const transport = await openCdpTransport(webSocketDebuggerUrl, onDrop);
  try {
    const browser = await puppeteer.connect({
      transport,
      defaultViewport: null,
      protocolTimeout: SCENE_RENDER_LIMIT_MS,
    });
    await disposeContextsOnDetach(browser);
    return browser;
  } catch (err) {
    transport.close();
    throw err;
  }
}

/**
 * Has the browser dispose of this connection's contexts however it ends: a
 * disconnect, a dropped connection or a stopped process. puppeteer has no
 * option for it, so it is added to the command.
 */
async function disposeContextsOnDetach(browser: Browser) {
  const connection = (await browser.target().createCDPSession()).connection()!;
  const send = connection.send.bind(connection);
  connection.send = ((method, params, options) =>
    send(
      method,
      method === "Target.createBrowserContext" ? { ...(params as object), disposeOnDetach: true } : params,
      options
    )) as typeof connection.send;
}

const TIMED_OUT = Symbol("timed out");

async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(resolve, ms, TIMED_OUT)));
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** A message from the scene page (scenePageRuntime.js), rebuilt from its known fields. */
interface PageMessage {
  type: "ready" | "drawn" | "error" | "unsupported";
  t?: number;
  duration?: number;
  message?: string;
}

const MESSAGE_TYPES = new Set(["ready", "drawn", "error", "unsupported"]);

function pageMessage(raw: unknown): PageMessage | null {
  const { type, t, duration, message } = (raw ?? {}) as Record<string, unknown>;
  if (typeof type !== "string" || !MESSAGE_TYPES.has(type)) return null;
  return {
    type: type as PageMessage["type"],
    ...(Number.isFinite(t) ? { t: t as number } : {}),
    ...(Number.isFinite(duration) && (duration as number) > 0 ? { duration: duration as number } : {}),
    ...(type === "error"
      ? { message: typeof message === "string" ? message.slice(0, ERROR_MESSAGE_CAP) : "Unknown error" }
      : {}),
  };
}

function renderError(message: PageMessage, t?: number): RenderError {
  const at = message.t ?? t;
  return { message: message.message!, ...(at === undefined ? {} : { t: at }) };
}

export function createInbox() {
  const queued: PageMessage[] = [];
  let wake = () => {};
  return {
    queued,
    push(raw: unknown) {
      const message = queued.length < QUEUE_CAP ? pageMessage(raw) : null;
      if (!message) return;
      queued.push(message);
      wake();
    },
    async next(): Promise<PageMessage> {
      while (queued.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      return queued.shift()!;
    },
  };
}

/**
 * Runs in the page before any scene code: sends the page's messages here, cut
 * to size, and drops console output and oversized direct calls. Some things still
 * reach the browser's debugger in full, so the transport has the hard limit.
 */
const FORWARD_MESSAGES = `(() => {
  for (const name of Object.keys(console)) console[name] = () => {};
  const binding = window.puppeteer_auroraSceneMessage;
  if (binding) {
    window.puppeteer_auroraSceneMessage = (payload) => {
      if (typeof payload === "string" && payload.length <= ${BINDING_PAYLOAD_CAP}) binding(payload);
    };
  }
  const text = (value) => (typeof value === "string" ? value.slice(0, ${ERROR_MESSAGE_CAP}) : undefined);
  window.addEventListener("message", (event) => {
    if (window !== window.top || event.source !== window || event.data?.aurora !== "scene") return;
    const { type, t, duration, message } = event.data;
    const number = (value) => (typeof value === "number" ? value : undefined);
    auroraSceneMessage({ type: text(type), t: number(t), duration: number(duration), message: text(message) });
  });
})();`;

/** A fresh scene page, loaded as far as its first `ready` or `error`. */
async function openScene(
  context: BrowserContext,
  code: string,
  { width, height, camera }: RenderRequest,
  assets: RenderAssets | undefined
) {
  const page = await context.newPage();
  const messages = createInbox();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.exposeFunction("auroraSceneMessage", (message: unknown) => messages.push(message));
  await page.evaluateOnNewDocument(FORWARD_MESSAGES);
  page.on("error", () => messages.push({ type: "error", message: "The scene crashed the browser tab." }));
  await page.setRequestInterception(true);
  const served = new Set<string>();
  page.on("request", async (request) => {
    try {
      const file = await sceneFile(request.url(), code, assets, served);
      if (!file) return await request.abort();
      const body = new Uint8Array(await file.arrayBuffer());
      await request.respond({ status: file.status, headers: file.headers.toJSON(), body });
    } catch {
      // The page closed while the request was waiting.
    }
  });
  await page.goto(`${SCENE_RENDER_ORIGIN}${scenePagePath(MODULE_PATH)}`, { waitUntil: "domcontentloaded", timeout: 0 });
  for (;;) {
    const message = await messages.next();
    if (message.type === "unsupported") {
      throw new BrowserUnavailableError(
        `The rendering browser cannot run scenes: it must be Chromium ${SCENE_MIN_CHROMIUM} or later, so that a ` +
          "scene's network access is blocked. This says nothing about the scene: tell the human."
      );
    }
    if (message.type === "error") return { page, messages, error: renderError(message) };
    if (message.type === "ready") {
      // Ahead of any time, so that every still of this page is drawn from it.
      if (camera && camera !== "scene") await post(page, { type: "camera", camera });
      return { page, messages, duration: message.duration ?? null };
    }
  }
}

interface Progress extends Omit<RenderResult, "status"> {
  /** The time being drawn; undefined while loading */
  t?: number;
}

/** Draws each time into `progress`, on a fresh page after an error because a failed page stops drawing. */
async function drawStills(context: BrowserContext, code: string, request: RenderRequest, progress: Progress) {
  const reported = new Set<string>();
  const report = (error: RenderError) => {
    const key = `${error.t}\n${error.message}`;
    if (reported.has(key) || reported.size >= REPORTED_ERRORS_CAP) return;
    reported.add(key);
    progress.errors.push(error);
  };
  const assets = await request.assets?.();
  let scene: Awaited<ReturnType<typeof openScene>> | undefined = await openScene(context, code, request, assets);
  if (scene.error) return report(scene.error);
  for (const t of resolveTimes(request.times, scene.duration!)) {
    // A second go is for an error left over from an earlier time.
    for (let attempt = 0; attempt < 2; attempt++) {
      progress.t = undefined;
      scene ??= await openScene(context, code, request, assets);
      if (scene.error) return report(scene.error);
      progress.t = t;
      const failure: RenderError | undefined = await draw(scene.page, scene.messages, t);
      if (!failure) {
        const png = await scene.page.screenshot({ encoding: "base64", captureBeyondViewport: false });
        progress.stills.push({ t, png });
        break;
      }
      report(failure);
      await scene.page.close();
      scene = undefined;
      if (failure.t === t) break;
    }
  }
  if (!scene) return;
  // One round trip, so that errors already raised have arrived.
  await scene.page.evaluate("0");
  for (const message of scene.messages.queued) if (message.type === "error") report(renderError(message, progress.t));
}

/** Sends a message to the scene page (scenePageRuntime.js). */
const post = (page: Page, message: object) =>
  page.evaluate(`window.postMessage(${JSON.stringify({ aurora: "scene", ...message })}, "*")`);

/** Null once the canvas shows `t`, or the error that stopped it. */
async function draw(page: Page, messages: ReturnType<typeof createInbox>, t: number): Promise<RenderError | undefined> {
  await post(page, { type: "time", t });
  for (;;) {
    const message = await messages.next();
    if (message.type === "error") return renderError(message, t);
    if (message.type === "drawn" && message.t === t) return undefined;
  }
}

export interface SceneRendererOptions {
  connect?: typeof connectBrowser;
  limitMs?: number;
  connectMs?: number;
  /** Kept back from the limit for closing the browser context */
  cleanupMs?: number;
}

export function createSceneRenderer(browserUrl: string, options: SceneRendererOptions = {}): SceneRenderer {
  const { connect = connectBrowser, limitMs = SCENE_RENDER_LIMIT_MS, connectMs = 5000, cleanupMs = 2000 } = options;

  async function render(code: string, request: RenderRequest, deadline: number): Promise<RenderResult> {
    let dropped: CdpLimit | undefined;
    const opening = (async () => {
      const browser = await connect(browserUrl, (limit) => (dropped = limit));
      try {
        return { browser, context: await browser.createBrowserContext() };
      } catch (err) {
        await browser.disconnect().catch(() => {});
        throw err;
      }
    })();
    const opened = await within(opening, Math.min(connectMs, deadline - Date.now())).catch((err) => {
      console.error("render_scene: cannot connect to the browser:", err);
      throw unreachable();
    });
    if (opened === TIMED_OUT) {
      // Disconnecting disposes of a context made after we stopped waiting.
      void opening.then(({ browser }) => browser.disconnect()).catch(() => {});
      throw unreachable();
    }
    const { browser, context } = opened;
    const progress: Progress = { stills: [], errors: [] };
    // A page waiting for a message would otherwise wait out the whole limit.
    const lost = new Promise<never>((_, reject) => browser.once("disconnected", () => reject(connectionLost(dropped))));
    lost.catch(() => {});
    try {
      const drawing = drawStills(context, code, request, progress);
      const done = await within(Promise.race([drawing, lost]), deadline - Date.now());
      const errors = [...progress.errors];
      if (done === TIMED_OUT) {
        errors.push({
          message:
            `The scene did not finish within the ${limitMs / 1000}-second limit and was stopped. ` +
            "Check for an endless loop or far too much work.",
          ...(progress.t === undefined ? {} : { t: progress.t }),
        });
      }
      const status = done === TIMED_OUT ? "timeout" : errors.length > 0 ? "error" : "ok";
      return { status, stills: [...progress.stills], errors };
    } catch (err) {
      if (err instanceof InvalidTimesError || err instanceof BrowserUnavailableError) throw err;
      console.error("render_scene failed:", err);
      if (!browser.connected) throw connectionLost(dropped);
      throw new BrowserUnavailableError(
        `The rendering browser failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      await within(context.close(), cleanupMs).catch(() => {});
      await browser.disconnect().catch(() => {});
    }
  }

  let queue: Promise<unknown> = Promise.resolve();
  return async (code, request) => {
    // The margin covers what runs outside the timers, so a call ends within the limit.
    const deadline = Date.now() + limitMs - cleanupMs - limitMs / 20;
    const turn = queue;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    queue = turn.then(() => held);
    try {
      // The limit covers the wait. A render given less than half of it would
      // report a timeout that is not the scene's doing.
      if ((await within(turn, limitMs / 2)) === TIMED_OUT) {
        throw new RendererBusyError("The renderer is busy with other scenes. Call render_scene again shortly.");
      }
      return await render(code, request, deadline);
    } finally {
      release();
    }
  };
}
