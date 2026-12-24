import { describe, it, expect } from "bun:test";
import {
  BrowserUnavailableError,
  createSceneRenderer,
  InvalidTimesError,
  loadBrowserUrl,
  RendererBusyError,
  resolveTimes,
  SCENE_RENDER_ORIGIN,
  sceneFile,
} from "./sceneRenderer";

const SIZE = { width: 768, height: 432 };

describe("resolveTimes", () => {
  it("defaults to start, middle and near end, or [0] for a static scene", () => {
    expect(resolveTimes(undefined, 10)).toEqual([0, 5, 9.5]);
    expect(resolveTimes(undefined, null)).toEqual([0]);
  });

  it("keeps the given times, rejecting any past the end of an animated scene", () => {
    expect(resolveTimes([10, 0], 10)).toEqual([10, 0]);
    expect(resolveTimes([99], null)).toEqual([99]);
    expect(() => resolveTimes([0, 10.1], 10)).toThrow(InvalidTimesError);
  });
});

describe("sceneFile", () => {
  const at = (path: string) => sceneFile(`${SCENE_RENDER_ORIGIN}${path}`, "export default 1");

  it("serves the page, its probes, Three.js and the one scene", async () => {
    const page = (await at("/scene/page?module=/scene/modules/render"))!;
    expect(page.headers.get("connection-allowlist")).toBe("(response-origin);webrtc=block");
    expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");
    expect((await at("/scene/probe/redirect"))!.status).toBe(302);
    expect((await at("/scene/lib/three.module.js"))!.headers.get("access-control-allow-origin")).toBe("*");
    const scene = (await at("/scene/modules/render"))!;
    expect(scene.headers.get("access-control-allow-origin")).toBe("null");
    expect(await scene.text()).toBe("export default 1");
  });

  it("refuses everything else", async () => {
    for (const url of [
      "https://example.com/scene/page",
      "http://scene.aurora.invalid/scene/page",
      `${SCENE_RENDER_ORIGIN}/api/preview/sessions`,
      `${SCENE_RENDER_ORIGIN}/scene/lib/nope.js`,
      `${SCENE_RENDER_ORIGIN}/scene/modules/a/b`,
      "file:///etc/passwd",
    ]) {
      expect(await sceneFile(url, "x")).toBeNull();
    }
  });
});

describe("loadBrowserUrl", () => {
  it("is on only for an http:// URL", () => {
    expect(loadBrowserUrl({ AURORA_BROWSER_URL: "http://browser:9222" })).toBe("http://browser:9222");
    for (const value of [undefined, "", "  ", "ws://browser:9222", "https://browser:9222", "browser"]) {
      expect(loadBrowserUrl({ AURORA_BROWSER_URL: value })).toBeUndefined();
    }
  });
});

/** A browser whose pages never finish loading, as with a scene stuck in a loop. */
function stuckBrowser() {
  const log: string[] = [];
  const connect = async () => {
    const context = {
      newPage: () => new Promise(() => {}),
      close: async () => void log.push("close"),
    };
    log.push("connect");
    return { connected: true, createBrowserContext: async () => context, disconnect: async () => void log.push("disconnect") };
  };
  return { log, connect: connect as any };
}

describe("createSceneRenderer without a browser", () => {
  it("times out, closing the browser context", async () => {
    const { log, connect } = stuckBrowser();
    const render = createSceneRenderer("http://x:1", { connect, limitMs: 200, cleanupMs: 50 });
    const started = Date.now();
    const result = await render("x", SIZE);
    expect(Date.now() - started).toBeLessThan(200);
    expect(result.status).toBe("timeout");
    expect(result.errors[0]!.message).toContain("did not finish");
    expect(log).toEqual(["connect", "close", "disconnect"]);
  });

  it("runs one render at a time, and turns away one that would have too little time left", async () => {
    const { log, connect } = stuckBrowser();
    const render = createSceneRenderer("http://x:1", { connect, limitMs: 300, cleanupMs: 20 });
    const first = render("x", SIZE);
    const second = render("x", SIZE);
    await expect(second).rejects.toBeInstanceOf(RendererBusyError);
    expect(log).toEqual(["connect"]);
    await first;
    await render("x", SIZE);
    expect(log).toEqual(["connect", "close", "disconnect", "connect", "close", "disconnect"]);
  });

  it("reports a browser it cannot reach, not a scene error", async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = closed.port;
    closed.stop(true);
    const render = createSceneRenderer(`http://localhost:${port}`);
    await expect(render("x", SIZE)).rejects.toBeInstanceOf(BrowserUnavailableError);
  });

  it("reports a browser that never answers as unreachable", async () => {
    const render = createSceneRenderer("http://x:1", { connect: () => new Promise(() => {}), connectMs: 20 });
    await expect(render("x", SIZE)).rejects.toBeInstanceOf(BrowserUnavailableError);
  });
});
