import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { threeLibraryFile } from "./threeLibrary";
import { scenePagePath } from "./routePaths";

const PORT = 5451;
const BASE = `http://127.0.0.1:${PORT}`;

for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;

const SCENE = `import * as THREE from 'three';
export const duration = 4;
export default function () {
  const zyzzyvaPlanet = new THREE.Mesh();
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() }; // 😀
}
`;

let artifactsDir: string;
let server: ReturnType<typeof createServer>;

beforeAll(() => {
  artifactsDir = mkdtempSync(join(tmpdir(), "aurora-mcp-scene-"));
  server = createServer(PORT, { artifactsDir, sceneRenderer: null });
});

afterAll(() => {
  server?.stop(true);
  rmSync(artifactsDir, { recursive: true, force: true });
});

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "scene-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

async function call(name: string, args: Record<string, unknown>) {
  const res = await withClient((client) => client.callTool({ name, arguments: args }));
  return { res, sc: res.structuredContent as any, text: (res.content as any[])[0]?.text as string };
}

const ALLOWLIST = "(response-origin);webrtc=block";
/** A supported browser; Bun's own user agent is not one. */
const CHROME = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
};
const asChrome = (url: string, headers: Record<string, string> = {}) => fetch(url, { headers: { ...CHROME, ...headers } });
const sid = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
const listed = async (session_id: string) => (await call("list_artifacts", { session_id })).sc?.artifacts ?? [];

async function search(query: string) {
  await server.indexer!.idle();
  return (await call("search_artifacts", { query })).sc.hits.map((h: any) => h.artifact_id);
}

describe("push_scene", () => {
  it("is registered, telling agents to pose from t alone; the read table lists scene", async () => {
    const { tools } = await withClient((client) => client.listTools());
    const push = tools.find((t) => t.name === "push_scene")!;
    expect(push.description).toContain("update(t)");
    expect(push.description).toContain("Chrome or Edge 152");
    expect(push.description).toContain("endless loop");
    expect(push.description).not.toContain("render_scene");
    expect(tools.find((t) => t.name === "read_artifact")!.description).toContain("mermaid | chart | ui | scene");
  });

  it("stores valid code and returns a deep link, artifact_id and a not-rendered notice", async () => {
    const session_id = sid("push");
    const { res, sc, text } = await call("push_scene", { session_id, title: "Orbit", code: SCENE });
    expect(res.isError).toBeFalsy();
    expect(sc.deep_link).toBe(`${BASE}/s/${session_id}`);
    expect(sc.created).toBe(true);
    expect(text).toContain(sc.artifact_id);
    expect(text).toContain("has not been rendered");
    expect((await listed(session_id))[0]).toMatchObject({ artifact_id: sc.artifact_id, type: "scene" });
    const read = await call("read_artifact", { session_id, artifact_id: sc.artifact_id });
    expect(read.res.content).toEqual([{ type: "text", text: SCENE }]);
  });

  it("replaces under the same artifact_id and broadcasts an update", async () => {
    const session_id = sid("replace");
    const first = (await call("push_scene", { session_id, title: "v1", code: SCENE })).sc;
    const code = "export default function () {}";
    const { sc } = await call("push_scene", { session_id, title: "v2", code, artifact_id: first.artifact_id });
    expect(sc.created).toBe(false);
    expect(await listed(session_id)).toHaveLength(1);
    expect((await call("read_artifact", { session_id, artifact_id: first.artifact_id })).text).toBe(code);
  });

  for (const [label, code, expected] of [
    ["a syntax error", "export default function () {\n  return (\n", /line \d+, column \d+/],
    ["no default export", "export const duration = 1;", /default export/],
    ["a disallowed import", "import x from 'lodash';\nexport default x", /"lodash"/],
    ["code over 256 KiB", `export default 1;//${"x".repeat(256 * 1024)}`, /256 KiB/],
  ] as const) {
    it(`rejects ${label} and stores nothing`, async () => {
      const session_id = sid("reject");
      const { res, text } = await call("push_scene", { session_id, title: "bad", code });
      expect(res.isError).toBe(true);
      expect(text).toMatch(expected);
      expect((await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts`)).status).toBe(404);
    });
  }

  it("is found by title and description, never by code, including after a description-only change", async () => {
    const session_id = sid("search");
    const args = { session_id, title: "Quokka orrery", code: SCENE };
    const { sc } = await call("push_scene", { ...args, description: "a wobbling narwhal moon" });
    expect(await search("quokka")).toContain(sc.artifact_id);
    expect(await search("narwhal")).toContain(sc.artifact_id);
    expect(await search("zyzzyvaPlanet")).toEqual([]);
    await call("push_scene", { ...args, description: "a spinning axolotl", artifact_id: sc.artifact_id });
    expect(await search("axolotl")).toContain(sc.artifact_id);
    expect(await search("narwhal")).toEqual([]);
  });
});

describe("scene files over HTTP", () => {
  const POLICY =
    "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; img-src data: blob:; style-src 'unsafe-inline'";

  it("serves the scene page under the sandbox policy, with an import map for three", async () => {
    const res = await asChrome(`${BASE}/scene/page?module=x`);
    expect(res.headers.get("content-security-policy")).toBe(`${POLICY}; connect-src blob: ${BASE}/scene/assets/`);
    expect(res.headers.get("connection-allowlist")).toBe(ALLOWLIST);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('"three": "/scene/lib/three.module.js"');
    expect(html).toContain('"three/addons/": "/scene/lib/addons/"');
  });

  const pageToken = async (modulePath: string) =>
    (await (await asChrome(`${BASE}${scenePagePath(modulePath)}`)).text()).match(/name="aurora-scene-token" content="([^"]+)"/)?.[1];

  it("serves a scene's source only with the token its scene page carries", async () => {
    const session_id = sid("module");
    const { sc } = await call("push_scene", { session_id, title: "m", code: SCENE });
    const path = `/scene/modules/${session_id}/${sc.artifact_id}`;
    const token = (await pageToken(`${path}?v=1`))!;
    const res = await asChrome(`${BASE}${path}?v=1&token=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("null");
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(SCENE);

    const other = (await call("push_scene", { session_id, title: "other", code: SCENE })).sc;
    const otherToken = await pageToken(`/scene/modules/${session_id}/${other.artifact_id}`);
    for (const query of ["", "?token=", "?token=nonsense", `?token=${token}0`, `?token=${otherToken}`]) {
      const refused = await asChrome(`${BASE}${path}${query}`);
      expect(refused.status).toBe(403);
      expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("keeps the scene page unreadable to other origins and mints tokens only for module paths", async () => {
    const res = await asChrome(`${BASE}${scenePagePath("/scene/modules/a/b")}`, { origin: "http://evil.test" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    for (const module of ["x", "/api/preview/sessions", "http://evil.test/scene/modules/a/b"]) {
      expect(await pageToken(module)).toBeUndefined();
    }
  });

  it("gives a browser without the network block no token, no runtime and no source", async () => {
    const session_id = sid("old");
    const { sc } = await call("push_scene", { session_id, title: "m", code: SCENE });
    const path = `/scene/modules/${session_id}/${sc.artifact_id}`;
    const token = await pageToken(path);
    const firefox = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0" };
    const old = { "sec-ch-ua": '"Google Chrome";v="151", "Chromium";v="151"' };
    for (const headers of [firefox, { ...CHROME, ...old }]) {
      const page = await (await fetch(`${BASE}${scenePagePath(path)}`, { headers })).text();
      expect(page).toContain('type: "unsupported"');
      expect(page).toContain("Chrome or Edge 152");
      expect(page).not.toContain("aurora-scene-token");
      expect(page).not.toContain("import(");
      expect((await fetch(`${BASE}${path}?token=${token}`, { headers })).status).toBe(403);
    }
  });

  it("serves the two probe URLs the page tests the block with", async () => {
    const target = await fetch(`${BASE}/scene/probe/target`);
    expect(target.status).toBe(200);
    expect(target.headers.get("content-type")).toContain("text/javascript");
    const redirect = await fetch(`${BASE}/scene/probe/redirect`, { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/scene/probe/target");
    expect(redirect.headers.get("cache-control")).toBe("no-store");
  });

  it("never sends scene source through the browser API", async () => {
    const session_id = sid("api");
    const { sc } = await call("push_scene", { session_id, title: "m", code: SCENE });
    const body = await (await asChrome(`${BASE}/api/preview/sessions/${session_id}/artifacts/${sc.artifact_id}`)).json();
    expect(body.meta.type).toBe("scene");
    expect(body.content).toBe("");
  });

  it("serves only scenes as modules", async () => {
    const session_id = sid("notscene");
    const { sc } = await call("push_markdown", { session_id, title: "m", content: "export default 1" });
    for (const id of [sc.artifact_id, "nope"]) {
      const path = `/scene/modules/${session_id}/${id}`;
      expect((await asChrome(`${BASE}${path}?token=${await pageToken(path)}`)).status).toBe(404);
    }
  });

  it("serves the pinned Three.js files with CORS, and nothing else", async () => {
    for (const path of ["three.module.js", "three.core.js", "addons/postprocessing/UnrealBloomPass.js"]) {
      const res = await fetch(`${BASE}/scene/lib/${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("content-type")).toContain("text/javascript");
      expect(await res.text()).toBe(threeLibraryFile(path)!);
    }
    for (const path of ["nope.js", "toString", "__proto__", "addons/..%2F..%2Fpackage.json"]) {
      expect((await fetch(`${BASE}/scene/lib/${path}`)).status).toBe(404);
    }
  });

  it("pins three to one exact version", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8"));
    expect(pkg.dependencies.three).toBe("0.188.0");
  });
});

describe("artifact blobs a scene frame could navigate to", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("http://outside.test")</script></svg>';

  it("are served so that nothing in them runs or reaches out, whole, partial or unsatisfiable", async () => {
    const session_id = sid("blob");
    const { sc } = await call("push_image", {
      session_id,
      title: "s",
      source: { base64: Buffer.from(svg).toString("base64"), mime: "image/svg+xml" },
    });
    const url = `${BASE}/api/preview/sessions/${session_id}/artifacts/${sc.artifact_id}/blob`;
    for (const [range, status] of [[undefined, 200], ["bytes=0-3", 206], ["bytes=9999-", 416]] as const) {
      const res = await fetch(url, range ? { headers: { range } } : undefined);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("connection-allowlist")).toBe(ALLOWLIST);
    }
  });

  it("run no script for video and audio either, which keep their own origin to play", async () => {
    for (const [tool, mime] of [["push_video", "video/mp4"], ["push_audio", "audio/x-custom"]] as const) {
      const session_id = sid("av");
      const { sc } = await call(tool, { session_id, title: "s", source: { base64: "AQID", mime } });
      const res = await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts/${sc.artifact_id}/blob`);
      expect(res.headers.get("content-security-policy")).toBe(
        "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; sandbox allow-same-origin"
      );
    }
  });
});

describe("media pushes must match their tool", () => {
  for (const [tool, mime] of [
    ["push_image", "text/html"],
    ["push_image", "video/mp4"],
    ["push_video", "text/html"],
    ["push_audio", "text/html"],
    ["push_image", "image/png, text/html"],
  ] as const) {
    it(`${tool} rejects ${mime} and stores nothing`, async () => {
      const session_id = sid("mime");
      const source = { base64: Buffer.from("<script></script>").toString("base64"), mime };
      const { res, text } = await call(tool, { session_id, title: "x", source });
      expect(res.isError).toBe(true);
      expect(text).toContain(mime);
      expect((await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts`)).status).toBe(404);
    });
  }
});

describe("/ws", () => {
  const upgrade = (origin?: string) =>
    new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, origin ? ({ headers: { origin } } as any) : undefined);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });

  it("accepts aurora's own page and non-browser clients, and refuses other origins", async () => {
    expect(await upgrade()).toBe(true);
    expect(await upgrade(BASE)).toBe(true);
    for (const origin of ["http://localhost:7914", "http://evil.test", "null"]) {
      expect(await upgrade(origin)).toBe(false);
    }
  });
});

describe("a media blob's content-type is one clean type", () => {
  const AV = "sandbox allow-same-origin";

  async function pushed(tool: string, mime: string) {
    const session_id = sid("clean");
    const { sc } = await call(tool, { session_id, title: "x", source: { base64: "AQID", mime } });
    return { session_id, artifact_id: sc.artifact_id as string };
  }

  async function served({ session_id, artifact_id }: { session_id: string; artifact_id: string }) {
    const res = await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts/${artifact_id}/blob`);
    return {
      type: res.headers.get("content-type"),
      sandbox: res.headers.get("content-security-policy")!.split("; ").at(-1),
    };
  }

  for (const [tool, mime, type, sandbox] of [
    ["push_image", "image/png;,text/html", "image/png", "sandbox"],
    ["push_video", "video/mp4;,text/html", "video/mp4", AV],
    ["push_video", "video/mp4; x=1, text/html", "video/mp4", AV],
    ["push_audio", "video/webm;,text/html", "video/webm", AV],
    ["push_video", "VIDEO/mp4", "video/mp4", AV],
  ] as const) {
    it(`${tool} stores ${mime} as ${type}`, async () => {
      expect(await served(await pushed(tool, mime))).toEqual({ type, sandbox });
    });
  }

  for (const [stored, type, sandbox] of [
    ["video/mp4;,text/html", "video/mp4", "sandbox"],
    ["video/mp4; x=1, text/html", "video/mp4", "sandbox"],
    ["video/mp4, text/html", "application/octet-stream", "sandbox"],
    ["VIDEO/mp4", "video/mp4", AV],
  ] as const) {
    it(`serves an older blob stored as ${stored} as ${type}`, async () => {
      const ref = await pushed("push_video", "video/mp4");
      const meta = join(artifactsDir, "sessions", ref.session_id, "artifacts", ref.artifact_id, "meta.json");
      writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), mime: stored }));
      expect(await served(ref)).toEqual({ type, sandbox });
    });
  }
});
