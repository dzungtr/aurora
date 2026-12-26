import { describe, it, expect } from "bun:test";
import {
  BrowserUnavailableError,
  createInbox,
  createSceneRenderer,
  InvalidTimesError,
  loadBrowserUrl,
  RendererBusyError,
  type RenderRequest,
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

describe("sceneFile with assets", () => {
  const bytes = new Uint8Array([0, 255, 128, 10]);
  const assets = { ship: { mime: "model/stl", bytes }, "$café": null };
  const at = (path: string) => sceneFile(`${SCENE_RENDER_ORIGIN}${path}`, "export default 1", assets);

  /** The URLs the page is told to load. */
  async function declared(): Promise<Record<string, string>> {
    const html = await (await at("/scene/page"))!.text();
    const content = html.match(/name="aurora-scene-assets" content="([^"]*)"/)![1]!;
    return JSON.parse(content.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
  }

  it("declares each asset on a URL the page may connect to, and serves its bytes", async () => {
    const urls = await declared();
    expect(Object.keys(urls)).toEqual(["ship", "$café"]);
    const policy = (await at("/scene/page"))!.headers.get("content-security-policy")!;
    for (const url of Object.values(urls)) {
      expect(url.startsWith(`${SCENE_RENDER_ORIGIN}/scene/assets/`)).toBe(true);
    }
    expect(policy).toContain(`${SCENE_RENDER_ORIGIN}/scene/assets/`);
    const ship = (await sceneFile(urls.ship!, "x", assets))!;
    expect(ship.status).toBe(200);
    expect(ship.headers.get("content-type")).toBe("model/stl");
    expect(ship.headers.get("access-control-allow-origin")).toBe("null");
    expect(new Uint8Array(await ship.arrayBuffer())).toEqual(bytes);
  });

  it("answers 404, readable by the page, for one that is gone", async () => {
    // As the browser reports it, percent-encoded.
    const gone = (await sceneFile(new URL((await declared())["$café"]!).href, "x", assets))!;
    expect(gone.status).toBe(404);
    expect(gone.headers.get("access-control-allow-origin")).toBe("null");
  });

  it("sandboxes the asset and the 404, since a scene can navigate to them", async () => {
    const urls = await declared();
    for (const url of Object.values(urls)) {
      const { headers } = (await sceneFile(new URL(url).href, "x", assets))!;
      expect(headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(headers.get("connection-allowlist")).toBe("(response-origin);webrtc=block");
      expect(headers.get("x-content-type-options")).toBe("nosniff");
      expect(headers.get("cache-control")).toBe("no-store");
    }
  });

  it("refuses what was not declared", async () => {
    for (const path of ["/scene/assets/render/other", "/scene/assets/render/constructor", "/scene/assets/render/%"]) {
      expect(await at(path)).toBeNull();
    }
    expect(await sceneFile(`${SCENE_RENDER_ORIGIN}/scene/assets/render/ship`, "x")).toBeNull();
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
    return {
      connected: true,
      once: () => {},
      createBrowserContext: async () => context,
      disconnect: async () => void log.push("disconnect"),
    };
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

  it("stays inside the limit when closing the context never finishes", async () => {
    const context = { newPage: () => new Promise(() => {}), close: () => new Promise(() => {}) };
    const browser = { connected: true, once: () => {}, createBrowserContext: async () => context, disconnect: async () => {} };
    const render = createSceneRenderer("http://x:1", { connect: async () => browser as any, limitMs: 400, cleanupMs: 100 });
    const started = Date.now();
    await render("x", SIZE);
    expect(Date.now() - started).toBeLessThan(395);
  });

  it("says at once when the connection is lost during a render", async () => {
    let lose!: () => void;
    const browser = {
      connected: true,
      once: (_: string, fn: () => void) => (lose = fn),
      createBrowserContext: async () => ({
        newPage: () => {
          browser.connected = false;
          lose();
          return new Promise(() => {});
        },
        close: async () => {},
      }),
      disconnect: async () => {},
    };
    const render = createSceneRenderer("http://x:1", { connect: async () => browser as any, limitMs: 5000 });
    await expect(render("x", SIZE)).rejects.toThrow("connection to the rendering browser was lost");
  }, 2000);

  it.each([
    ["message", "data: URL"],
    ["total", "in total"],
  ] as const)("names the cause when the %s limit drops the connection", async (limit, cause) => {
    let lose!: () => void;
    let drop!: (limit: "message" | "total") => void;
    const browser = {
      connected: true,
      once: (_: string, fn: () => void) => (lose = fn),
      createBrowserContext: async () => ({
        newPage: () => {
          browser.connected = false;
          drop(limit);
          lose();
          return new Promise(() => {});
        },
        close: async () => {},
      }),
      disconnect: async () => {},
    };
    const connect = async (_: string, onDrop?: typeof drop) => ((drop = onDrop!), browser as any);
    const failure = createSceneRenderer("http://x:1", { connect, limitMs: 5000 })("x", SIZE);
    await expect(failure).rejects.toThrow(cause);
    await expect(failure).rejects.toThrow("CanvasTexture or a blob: URL");
  }, 2000);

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

/** A browser whose scene posts whatever `flood` sends after it has drawn. */
function floodingBrowser(flood: (send: (message: unknown) => void) => void) {
  let send!: (message: unknown) => void;
  const page = {
    setViewport: async () => {},
    exposeFunction: async (_name: string, fn: typeof send) => void (send = fn),
    evaluateOnNewDocument: async () => {},
    setRequestInterception: async () => {},
    on: () => {},
    goto: async () => send({ type: "ready", duration: null }),
    evaluate: async (source: string) => {
      if (!source.includes("postMessage")) return;
      send({ type: "drawn", t: 0 });
      flood(send);
    },
    screenshot: async () => "png",
    close: async () => {},
  };
  const context = { newPage: async () => page, close: async () => {} };
  const browser = { connected: true, once: () => {}, createBrowserContext: async () => context, disconnect: async () => {} };
  return (async () => browser) as any;
}

describe("messages a scene controls", () => {
  it("queues a bounded number, keeping only known fields at a bounded size", () => {
    const inbox = createInbox();
    inbox.push({ type: "junk" });
    inbox.push(null);
    inbox.push({ type: "error", message: "x".repeat(1_000_000), t: "soon", extra: "y".repeat(1_000_000) });
    expect(inbox.queued).toEqual([{ type: "error", message: "x".repeat(2000) }]);
    for (let i = 0; i < 100_000; i++) inbox.push({ type: "error", message: `e${i}` });
    expect(inbox.queued).toHaveLength(100);
  });

  it("copes with fields of the wrong kind", () => {
    const inbox = createInbox();
    inbox.push({ type: "error", message: { toString: "not a function" }, t: NaN });
    inbox.push({ type: "ready", duration: Infinity });
    expect(inbox.queued).toEqual([{ type: "error", message: "Unknown error" }, { type: "ready" }]);
  });

  it("reports at most 20 distinct errors", async () => {
    const connect = floodingBrowser((send) => {
      for (let i = 0; i < 50_000; i++) send({ type: "error", t: 0, message: `e${Math.floor(i / 2)}` });
    });
    const result = await createSceneRenderer("http://x:1", { connect })("x", SIZE);
    expect(result.status).toBe("error");
    expect(result.errors.map((e) => e.message)).toEqual(Array.from({ length: 20 }, (_, i) => `e${i}`));
  });
});

describe("camera", () => {
  /** A browser with an animated scene, recording what is posted to each page. */
  function recordingBrowser() {
    const pages: any[][] = [];
    let send!: (message: unknown) => void;
    const newPage = async () => {
      const posted: any[] = [];
      pages.push(posted);
      return {
        setViewport: async () => {},
        exposeFunction: async (_name: string, fn: typeof send) => void (send = fn),
        evaluateOnNewDocument: async () => {},
        setRequestInterception: async () => {},
        on: () => {},
        goto: async () => send({ type: "ready", duration: 10 }),
        evaluate: async (source: string) => {
          const json = source.match(/^window\.postMessage\((.*), "\*"\)$/)?.[1];
          if (!json) return;
          const message = JSON.parse(json);
          posted.push(message);
          if (message.type !== "time") return;
          send(message.t === 5 ? { type: "error", t: 5, message: "boom" } : { type: "drawn", t: message.t });
        },
        screenshot: async () => "png",
        close: async () => {},
      };
    };
    const context = { newPage, close: async () => {} };
    const browser = { connected: true, once: () => {}, createBrowserContext: async () => context, disconnect: async () => {} };
    return { pages, connect: (async () => browser) as any };
  }

  const posted = async (camera?: RenderRequest["camera"]) => {
    const { pages, connect } = recordingBrowser();
    await createSceneRenderer("http://x:1", { connect })("x", { ...SIZE, times: [0, 5, 9], camera });
    return pages.map((messages) => messages.map(({ type, camera, t }) => (type === "camera" ? camera : t)));
  };

  it("is posted before the first time on every page, including a reload after an error", async () => {
    const custom = { position: [1, 2, 3], target: [0, 0, 0] } as const;
    for (const camera of ["top", custom] as RenderRequest["camera"][]) {
      expect(await posted(camera)).toEqual([[camera, 0, 5], [camera, 9]] as any);
    }
  });

  it("is not posted for the scene's own camera", async () => {
    expect(await posted()).toEqual([[0, 5], [9]]);
    expect(await posted("scene")).toEqual([[0, 5], [9]]);
  });
});

/**
 * A browser whose pages each ask for every URL in `urls` and then report an
 * error at the first time, so that the renderer opens another page for the next.
 */
function askingBrowser(urls: string[]) {
  const pages: (number | "refused")[][] = [];
  const newPage = async () => {
    const answers: (number | "refused")[] = [];
    pages.push(answers);
    let send!: (message: unknown) => void;
    let onRequest!: (request: unknown) => Promise<void>;
    return {
      setViewport: async () => {},
      exposeFunction: async (_name: string, fn: typeof send) => void (send = fn),
      evaluateOnNewDocument: async () => {},
      setRequestInterception: async () => {},
      on: (event: string, fn: typeof onRequest) => void (event === "request" && (onRequest = fn)),
      goto: async () => {
        for (const url of urls) {
          await onRequest({
            url: () => url,
            respond: async ({ status }: { status: number }) => void answers.push(status),
            abort: async () => void answers.push("refused"),
          });
        }
        send({ type: "ready", duration: 10 });
      },
      evaluate: async (source: string) => {
        if (source.includes("postMessage")) send({ type: "error", message: "boom", t: JSON.parse(source.match(/"t":[0-9]+/)![0].slice(4)) });
      },
      screenshot: async () => "png",
      close: async () => {},
    };
  };
  const context = { newPage, close: async () => {} };
  const browser = { connected: true, once: () => {}, createBrowserContext: async () => context, disconnect: async () => {} };
  return { pages, connect: (async () => browser) as any };
}

describe("createSceneRenderer with assets", () => {
  const file = { mime: "model/stl", bytes: new Uint8Array([1]) };
  const assetUrl = (name: string) => `${SCENE_RENDER_ORIGIN}/scene/assets/render/${name}`;

  it("answers each declared asset once per page, whatever the query", async () => {
    const urls = ["ship", "ship", "ship?2", "gone", "gone?2"].map(assetUrl);
    const { pages, connect } = askingBrowser(urls);
    let loads = 0;
    const assets = async () => (loads++, { ship: file, gone: null });
    const render = createSceneRenderer("http://x:1", { connect });
    await render("x", { ...SIZE, times: [1, 2], assets });
    const once = [200, "refused", "refused", 404, "refused"] as const;
    expect(pages).toEqual([[...once], [...once]]);
    expect(loads).toBe(1);
  });

  it("reads a waiting render's files only when its turn starts", async () => {
    const { connect } = stuckBrowser();
    const read: string[] = [];
    const loader = (name: string) => async () => (read.push(name), {});
    const render = createSceneRenderer("http://x:1", { connect, limitMs: 400, cleanupMs: 20 });
    const first = render("x", { ...SIZE, assets: loader("first") });
    const second = render("x", { ...SIZE, assets: loader("second") });
    second.catch(() => {});
    await Bun.sleep(50);
    expect(read).toEqual(["first"]);
    await first;
    await second.catch(() => {});
  });
});
