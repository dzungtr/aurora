// The main seam for assets (spec #149): the MCP surface and HTTP server against
// a real server with a temporary store.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { scenePagePath, sceneModulePath } from "./routePaths";
import { sceneOrigin } from "./scenePage";
import { asciiStl, binaryStl, glb, glbFrom, hdr, obj, ply } from "./tinyAssets";

const PORT = 5477;
const BASE = `http://127.0.0.1:${PORT}`;
const CAP = 100_000;

for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;

let dir: string;
let server: ReturnType<typeof createServer>;
let files: ReturnType<typeof Bun.serve>;
const served = new Map<string, Uint8Array>();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "aurora-mcp-asset-"));
  server = createServer(PORT, { artifactsDir: join(dir, "store"), sceneRenderer: null, mediaSizeCap: CAP });
  files = Bun.serve({
    port: 0,
    fetch(req) {
      const bytes = served.get(new URL(req.url).pathname);
      return bytes ? new Response(new Uint8Array(bytes)) : new Response("", { status: 404 });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  files?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "asset-test", version: "0.0.1" });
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

const sid = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
function onDisk(name: string, bytes: Uint8Array) {
  const path = join(dir, `${crypto.randomUUID()}-${name}`);
  writeFileSync(path, bytes);
  return { path };
}
function onWeb(name: string, bytes: Uint8Array) {
  const path = `/${crypto.randomUUID()}-${name}`;
  served.set(path, bytes);
  return { url: `http://127.0.0.1:${files.port}${path}` };
}
async function push(format: string, bytes: Uint8Array, extra: Record<string, unknown> = {}) {
  const session_id = (extra.session_id as string) ?? sid(format);
  const result = await call("push_asset", { session_id, title: `a ${format}`, format, source: onDisk(`a.${format}`, bytes), ...extra });
  return { ...result, session_id };
}
const listed = async (session_id: string) => (await call("list_artifacts", { session_id })).sc?.artifacts ?? [];
const api = (session_id: string, artifact_id: string) => `${BASE}/api/preview/sessions/${session_id}/artifacts/${artifact_id}`;

const CHROME = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
};
const asChrome = (path: string) => fetch(BASE + path, { headers: CHROME });

/** The scene page for an artifact, with the assets it is told to load. */
async function scenePage(session_id: string, artifact_id: string) {
  const res = await asChrome(scenePagePath(sceneModulePath(session_id, artifact_id, "1")));
  const html = await res.text();
  const attribute = html.match(/<meta name="aurora-scene-assets" content="([^"]*)">/)?.[1];
  const unescaped = attribute?.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&");
  return {
    res,
    html,
    csp: res.headers.get("content-security-policy")!,
    token: html.match(/<meta name="aurora-scene-token" content="([^"]*)">/)?.[1],
    assets: unescaped ? (JSON.parse(unescaped) as Record<string, string>) : undefined,
  };
}

/** A request with a Host header of the caller's choosing. */
function pageWithHost(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: PORT, path: "/scene/page", headers: { ...CHROME, host } }, (res) => {
      res.resume();
      resolve(String(res.headers["content-security-policy"]));
    })
      .on("error", reject)
      .end();
  });
}

const FORMATS = [
  ["glb", glb()],
  ["stl", binaryStl()],
  ["obj", obj()],
  ["ply", ply()],
  ["hdr", hdr()],
] as const;

describe("push_asset", () => {
  it("is registered with the five formats, and the read table covers assets", async () => {
    const { tools } = await withClient((client) => client.listTools());
    const tool = tools.find((t) => t.name === "push_asset")!;
    expect((tool.inputSchema as any).properties.format.enum).toEqual(["glb", "stl", "obj", "ply", "hdr"]);
    expect(tools.find((t) => t.name === "read_artifact")!.description).toContain("- asset");
    expect(tools.find((t) => t.name === "list_artifacts")!.description).toContain("- asset");
  });

  for (const [format, bytes] of FORMATS) {
    for (const [from, source] of [
      ["path", () => onDisk(`a.${format}`, bytes)],
      ["url", () => onWeb(`a.${format}`, bytes)],
    ] as const) {
      it(`stores a .${format} by ${from} byte for byte, then lists, reads and finds it`, async () => {
        const session_id = sid(format);
        const title = `Wombat ${format} ${from} ${crypto.randomUUID().slice(0, 8)}`;
        const { res, sc, text } = await call("push_asset", {
          session_id, title, format, source: source(), description: "a marmalade gearbox",
        });
        expect(res.isError).toBeFalsy();
        expect(sc).toMatchObject({ created: true, deep_link: `${BASE}/s/${session_id}` });
        expect(text).toContain(sc.artifact_id);

        const [meta] = await listed(session_id);
        expect(meta).toMatchObject({ artifact_id: sc.artifact_id, type: "asset", format, size: bytes.length });
        expect(meta.up).toBe(format === "hdr" ? undefined : "y");

        const stored = await fetch(`${api(session_id, sc.artifact_id)}/blob`);
        expect(Buffer.from(await stored.arrayBuffer()).equals(bytes)).toBe(true);

        const read = await call("read_artifact", { session_id, artifact_id: sc.artifact_id });
        expect(read.res.content).toHaveLength(1);
        for (const fact of [`.${format}`, `${bytes.length} bytes`, sc.artifact_id, "a marmalade gearbox"]) {
          expect(read.text).toContain(fact);
        }
        expect(JSON.stringify(read.res)).not.toContain(Buffer.from(bytes).toString("base64").slice(0, 24));

        await server.indexer!.idle();
        for (const query of [title, "marmalade"]) {
          const found = await call("search_artifacts", { query, type: "asset", session_id });
          expect(found.sc.hits.map((h: any) => h.artifact_id)).toEqual([sc.artifact_id]);
        }
      });
    }
  }

  it("accepts an ASCII .stl", async () => {
    expect((await push("stl", asciiStl())).res.isError).toBeFalsy();
  });

  it("records up, and keeps the file as pushed", async () => {
    const { sc, session_id } = await push("stl", binaryStl(), { up: "z" });
    expect((await listed(session_id))[0].up).toBe("z");
    const stored = await fetch(`${api(session_id, sc.artifact_id)}/blob`);
    expect(Buffer.from(await stored.arrayBuffer()).equals(binaryStl())).toBe(true);
  });

  for (const [label, format, bytes, expected] of [
    ["text named as a .glb", "glb", Buffer.from("hello"), /Not a \.glb/],
    ["a Draco .glb", "glb", glbFrom({ extensionsRequired: ["KHR_draco_mesh_compression"] }), /KHR_draco_mesh_compression/],
    ["a .glb with an outside .bin", "glb", glbFrom({ buffers: [{ uri: "cube.bin", byteLength: 1 }] }), /cube\.bin/],
    ["a file over the cap", "stl", Buffer.alloc(CAP + 1), /cap/],
  ] as const) {
    for (const [from, source] of [
      ["path", () => onDisk(`x.${format}`, bytes)],
      ["url", () => onWeb(`x.${format}`, bytes)],
    ] as const) {
      it(`refuses ${label} by ${from} and stores nothing`, async () => {
        const session_id = sid("bad");
        const { res, text } = await call("push_asset", { session_id, title: "bad", format, source: source() });
        expect(res.isError).toBe(true);
        expect(text).toMatch(expected);
        // A path is capped too, so it is never offered as the way round the cap.
        expect(text).not.toContain("by local path");
        expect((await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts`)).status).toBe(404);
      });
    }
  }

  it("keeps the old file when a replacement is refused", async () => {
    const first = await push("glb", glb());
    const again = await push("glb", Buffer.from("broken"), {
      session_id: first.session_id,
      artifact_id: first.sc.artifact_id,
    });
    expect(again.res.isError).toBe(true);
    const stored = await fetch(`${api(first.session_id, first.sc.artifact_id)}/blob`);
    expect((await stored.arrayBuffer()).byteLength).toBe(glb().length);
  });

  it("refuses a missing, doubled or relative source, and up on an .hdr", async () => {
    const args = { session_id: sid("source"), title: "t", format: "glb" };
    for (const [extra, expected] of [
      [{}, /source is required/],
      [{ source: {} }, /exactly one of path or url/],
      [{ source: { path: "/a", url: "http://a" } }, /exactly one of path or url/],
      [{ source: { path: "a.glb" } }, /absolute/],
      [{ source: { path: join(dir, "nope.glb") } }, /not found/],
    ] as const) {
      const { res, text } = await call("push_asset", { ...args, ...extra });
      expect(res.isError).toBe(true);
      expect(text).toMatch(expected);
    }
    const withUp = await push("hdr", hdr(), { up: "z" });
    expect(withUp.res.isError).toBe(true);
    expect(withUp.text).toContain("up");
  });

  it("replaces under the same artifact_id and broadcasts an update", async () => {
    const first = await push("glb", glb());
    const { session_id } = first;
    const events: any[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((open) => (socket.onopen = open));
    socket.onmessage = (event) => events.push(JSON.parse(String(event.data)));
    const second = await push("obj", obj(), { session_id, artifact_id: first.sc.artifact_id });
    expect(second.sc.created).toBe(false);
    await Bun.sleep(50);
    socket.close();
    expect(events).toEqual([{ event: "updated", session_id, artifact_id: first.sc.artifact_id }]);
    expect(await listed(session_id)).toMatchObject([{ format: "obj", mime: "model/obj" }]);
  });
});

describe("the model viewer's scene files", () => {
  it("serves the viewer as the module of a model asset, told to load that asset", async () => {
    const { sc, session_id } = await push("stl", binaryStl(), { up: "z" });
    const page = await scenePage(session_id, sc.artifact_id);
    expect(page.res.status).toBe(200);
    expect(Object.keys(page.assets!)).toEqual(["model"]);
    expect(page.assets!.model).toStartWith(`/scene/assets/${session_id}/${sc.artifact_id}?`);

    const module = await asChrome(`${sceneModulePath(session_id, sc.artifact_id, "1")}&token=${page.token}`);
    expect(module.status).toBe(200);
    expect(module.headers.get("access-control-allow-origin")).toBe("null");
    expect(await module.text()).toContain('export default viewer("stl", "z");');

    const file = await asChrome(page.assets!.model!);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer()).equals(binaryStl())).toBe(true);
    expect(file.headers.get("content-type")).toBe("model/stl");
    expect(file.headers.get("access-control-allow-origin")).toBe("null");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("content-security-policy")).toContain("sandbox");
    expect(file.headers.get("connection-allowlist")).toBe("(response-origin);webrtc=block");
  });

  it("refuses an asset URL without a valid token, or from a browser that cannot run scenes", async () => {
    const { sc, session_id } = await push("glb", glb());
    const url = (await scenePage(session_id, sc.artifact_id)).assets!.model!;
    const path = url.split("?")[0]!;
    expect((await asChrome(path)).status).toBe(403);
    expect((await asChrome(`${path}?token=1.nope`)).status).toBe(403);
    expect((await fetch(BASE + url)).status).toBe(403);
    // A token is for one file only.
    const other = await push("glb", glb());
    expect((await asChrome(url.replace(sc.artifact_id, other.sc.artifact_id).replace(session_id, other.session_id))).status).toBe(403);
  });

  it("gives no viewer to an .hdr, and no assets to a scene that declares none", async () => {
    const lighting = await push("hdr", hdr());
    const page = await scenePage(lighting.session_id, lighting.sc.artifact_id);
    expect(page.assets).toBeUndefined();
    const module = await asChrome(`${sceneModulePath(lighting.session_id, lighting.sc.artifact_id, "1")}&token=${page.token}`);
    expect(module.status).toBe(404);

    const session_id = sid("scene");
    const scene = await call("push_scene", { session_id, title: "s", code: "export default function () {}" });
    expect((await scenePage(session_id, scene.sc.artifact_id)).assets).toBeUndefined();
  });

  it("lets the scene page connect to blob: and the asset path of a valid host only", async () => {
    expect(await pageWithHost("aurora.lan:8080")).toEndWith("; connect-src blob: http://aurora.lan:8080/scene/assets/");
    for (const host of ["evil.example;script-src *", "a.example *", "a.example/api/", "*", "a.example,b.example"]) {
      expect(sceneOrigin("http:", host)).toBeNull();
      // The HTTP server refuses some of these itself, and then sends no policy.
      const csp = await pageWithHost(host);
      if (csp !== "undefined") expect(csp).toEndWith("; connect-src blob:");
      expect(csp).not.toContain("example");
    }
    expect(sceneOrigin("https:", "[::1]:7634")).toBe("https://[::1]:7634");
    const csp = await pageWithHost(`127.0.0.1:${PORT}`);
    expect(csp.match(/connect-src [^;]*/)![0]).toBe(`connect-src blob: http://127.0.0.1:${PORT}/scene/assets/`);
    expect(csp).not.toContain("allow-same-origin");
  });
});
