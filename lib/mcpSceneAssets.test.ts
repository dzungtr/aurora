// Scenes that use assets (spec #149, D3 to D8, D14), through the MCP surface and HTTP.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { ArtifactStore } from "./artifactStore";
import { sceneModulePath, scenePagePath } from "./routePaths";
import { glb, png } from "./tinyAssets";

const PORT = 5481;
const BASE = `http://127.0.0.1:${PORT}`;
const CAP = 64 * 1024;

for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;

const SCENE = `import * as THREE from 'three';
export default function () {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() };
}
`;

const CHROME = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36",
};
const asChrome = (path: string) => fetch(BASE + path, { headers: CHROME });

let artifactsDir: string;
let server: ReturnType<typeof createServer>;

beforeAll(() => {
  artifactsDir = mkdtempSync(join(tmpdir(), "aurora-mcp-scene-assets-"));
  server = createServer(PORT, { artifactsDir, sceneRenderer: null, mediaSizeCap: CAP });
});

afterAll(() => {
  server?.stop(true);
  rmSync(artifactsDir, { recursive: true, force: true });
});

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "scene-assets-test", version: "0.0.1" });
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
const listed = async (session_id: string) => (await call("list_artifacts", { session_id })).sc?.artifacts ?? [];

function onDisk(name: string, bytes: Uint8Array): { path: string } {
  const path = join(artifactsDir, `${crypto.randomUUID()}-${name}`);
  writeFileSync(path, bytes);
  return { path };
}

async function pushModel(session_id: string, extra: Record<string, unknown> = {}, bytes: Uint8Array = glb()) {
  const args = { session_id, title: "Ship", format: "glb", source: onDisk("a.glb", bytes), ...extra };
  return (await call("push_asset", args)).sc.artifact_id as string;
}

async function pushImage(session_id: string, bytes: Uint8Array = png(0, 255, 0), extra: Record<string, unknown> = {}) {
  const source = { base64: Buffer.from(bytes).toString("base64"), mime: "image/png" };
  return (await call("push_image", { session_id, title: "Skin", source, ...extra })).sc.artifact_id as string;
}

const pushScene = (session_id: string, assets?: Record<string, string>, extra: Record<string, unknown> = {}) =>
  call("push_scene", { session_id, title: "Fleet", code: SCENE, assets, ...extra });

/** The name to URL map the scene page is told to load. */
async function declared(session_id: string, artifact_id: string): Promise<Record<string, string> | undefined> {
  const html = await (await asChrome(scenePagePath(sceneModulePath(session_id, artifact_id, "1")))).text();
  const content = html.match(/<meta name="aurora-scene-assets" content="([^"]*)">/)?.[1];
  return content && JSON.parse(content.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
}

const remove = (session_id: string, artifact_id: string) =>
  fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts/${artifact_id}`, { method: "DELETE" });

describe("push_scene with assets", () => {
  it("explains assets with an example", async () => {
    const { tools } = await withClient((client) => client.listTools());
    const { description } = tools.find((t) => t.name === "push_scene")!;
    expect(description).toContain("assets.ship");
    expect(description).toContain("assets: { ship:");
  });

  it("stores the names, and the page loads each declared asset and image", async () => {
    const session_id = sid("use");
    const ship = await pushModel(session_id);
    const skin = await pushImage(session_id);
    const { res, sc } = await pushScene(session_id, { ship, skin });
    expect(res.isError).toBeFalsy();
    expect((await listed(session_id)).at(-1).assets).toEqual({ ship, skin });

    const urls = (await declared(session_id, sc.artifact_id))!;
    expect(Object.keys(urls)).toEqual(["ship", "skin"]);
    for (const [name, bytes, mime] of [
      ["ship", glb(), "model/gltf-binary"],
      ["skin", png(0, 255, 0), "image/png"],
    ] as const) {
      const response = await asChrome(urls[name]!);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(mime);
      expect(response.headers.get("access-control-allow-origin")).toBe("null");
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    }
  });

  it("refuses the URL of an asset the scene did not declare", async () => {
    const session_id = sid("undeclared");
    const ship = await pushModel(session_id);
    const other = await pushModel(session_id);
    const { sc } = await pushScene(session_id, { ship });
    const url = (await declared(session_id, sc.artifact_id))!.ship!;
    expect((await asChrome(url.replace(ship, other))).status).toBe(403);
    expect((await asChrome(url.split("&token=")[0]!)).status).toBe(403);
  });

  it("drops the assets when pushed again without them", async () => {
    const session_id = sid("again");
    const ship = await pushModel(session_id);
    const { sc } = await pushScene(session_id, { ship });
    await pushScene(session_id, undefined, { artifact_id: sc.artifact_id });
    expect((await listed(session_id)).at(-1).assets).toBeUndefined();
    expect(await declared(session_id, sc.artifact_id)).toBeUndefined();
  });

  const refused = async (session_id: string, assets: Record<string, string>) => {
    const before = (await listed(session_id)).length;
    const { res, text } = await pushScene(session_id, assets);
    expect(res.isError).toBe(true);
    expect(await listed(session_id)).toHaveLength(before);
    return text;
  };

  it("refuses an asset that does not exist or is in another session, naming it", async () => {
    const session_id = sid("missing");
    const elsewhere = await pushModel(sid("elsewhere"));
    await pushModel(session_id);
    for (const id of ["nothing", elsewhere]) {
      const text = await refused(session_id, { keel: id });
      expect(text).toContain("keel");
      expect(text).toContain(id);
    }
  });

  it("refuses an artifact a scene cannot use", async () => {
    const session_id = sid("type");
    const note = (await call("push_markdown", { session_id, title: "n", content: "x" })).sc.artifact_id;
    expect(await refused(session_id, { note })).toContain("markdown");
  });

  it("refuses names that are not JavaScript identifiers", async () => {
    const session_id = sid("names");
    const ship = await pushModel(session_id);
    for (const name of ["my ship", "1st", "a-b", "class", ""]) {
      expect(await refused(session_id, { [name]: ship })).toContain("identifier");
    }
    for (const name of ["_a", "$b", "café"]) {
      expect((await pushScene(session_id, { [name]: ship })).res.isError).toBeFalsy();
    }
  });

  it("takes up to 8 assets", async () => {
    const session_id = sid("count");
    const ship = await pushModel(session_id);
    const named = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${i}`, ship]));
    expect((await pushScene(session_id, named(8))).res.isError).toBeFalsy();
    expect(await refused(session_id, named(9))).toContain("8");
  });

  it("refuses assets over the total size cap", async () => {
    const session_id = sid("total");
    const big = await pushImage(session_id, Buffer.concat([png(1, 2, 3), Buffer.alloc(CAP / 2)]));
    expect((await pushScene(session_id, { one: big })).res.isError).toBeFalsy();
    expect(await refused(session_id, { one: big, two: big })).toContain("in total");
  });
});

describe("reads", () => {
  it("lists a scene's assets in a second block, leaving the code block as it was", async () => {
    const session_id = sid("read");
    const ship = await pushModel(session_id);
    const { sc } = await pushScene(session_id, { ship });
    const { res, sc: read } = await call("read_artifact", { session_id, artifact_id: sc.artifact_id });
    const blocks = res.content as { text: string }[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.text).toBe(SCENE);
    expect(blocks[1]!.text).toContain(`ship: ${ship}`);
    expect(read.text).toBe(SCENE);
    expect(read.assets).toEqual({ ship });
  });

  it("lists the scenes using an asset or an image", async () => {
    const session_id = sid("used");
    const ship = await pushModel(session_id);
    const skin = await pushImage(session_id);
    const read = (artifact_id: string) => call("read_artifact", { session_id, artifact_id });
    expect((await read(ship)).text).not.toContain("used by");
    expect((await read(skin)).res.content).toHaveLength(1);
    const { sc } = await pushScene(session_id, { ship, skin });
    expect((await read(ship)).text).toContain(`used by scenes: ${sc.artifact_id} ("Fleet")`);
    const image = (await read(skin)).res.content as any[];
    expect(image.map((b) => b.type)).toEqual(["image", "text"]);
    expect(image[1].text).toContain(sc.artifact_id);
  });
});

describe("a scene follows its assets", () => {
  /** The live events sent while `act` runs. */
  async function events(act: () => Promise<unknown>) {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const seen: any[] = [];
    socket.onmessage = (message) => seen.push(JSON.parse(String(message.data)));
    await new Promise((resolve) => (socket.onopen = resolve));
    await act();
    await Bun.sleep(100);
    socket.close();
    return seen;
  }

  it("serves a replaced asset, and 404 for a deleted one or one of another type", async () => {
    const session_id = sid("follow");
    const ship = await pushModel(session_id);
    const skin = await pushImage(session_id);
    const { sc } = await pushScene(session_id, { ship, skin });
    await pushImage(session_id, png(255, 0, 0), { artifact_id: skin });
    let urls = (await declared(session_id, sc.artifact_id))!;
    expect(Buffer.from(await (await asChrome(urls.skin!)).arrayBuffer()).equals(png(255, 0, 0))).toBe(true);

    await call("push_markdown", { session_id, title: "now a note", content: "x", artifact_id: skin });
    await remove(session_id, ship);
    urls = (await declared(session_id, sc.artifact_id))!;
    expect(Object.keys(urls)).toEqual(["ship", "skin"]);
    const gone = await asChrome(urls.ship!);
    expect(gone.status).toBe(404);
    // Without this the origin-less scene page cannot tell 404 from a network failure.
    expect(gone.headers.get("access-control-allow-origin")).toBe("null");
    expect(gone.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect((await asChrome(urls.skin!)).status).toBe(404);
  });

  it("announces the deletion of an asset that a scene uses, and no other", async () => {
    const session_id = sid("announce");
    const used = await pushModel(session_id);
    const unused = await pushModel(session_id);
    await pushScene(session_id, { used });
    expect(await events(() => remove(session_id, unused))).toEqual([]);
    expect(await events(() => remove(session_id, used))).toEqual([
      { event: "updated", session_id, artifact_id: used, deleted: true },
    ]);
  });
});

describe("channel pruning", () => {
  it("keeps what a remaining scene uses, and prunes it once that scene goes", async () => {
    const session_id = sid("channel");
    const store = new ArtifactStore(artifactsDir);
    const ship = await pushModel(session_id);
    const skin = await pushImage(session_id);
    const spare = await pushModel(session_id);
    const scene = (await pushScene(session_id, { ship, skin })).sc.artifact_id;
    const age = async (id: string) => {
      const meta = await store.getArtifactMeta(session_id, id);
      writeFileSync(
        join(artifactsDir, "sessions", session_id, "artifacts", id, "meta.json"),
        JSON.stringify({ ...meta, updated_at: "2020-01-01T00:00:00Z" })
      );
    };
    for (const id of [ship, skin, spare]) await age(id);
    const note = () =>
      call("push_markdown", { session_id, title: "n", content: "x", session_kind: "channel", retention_days: 1 });
    const ids = async () => (await listed(session_id)).map((a: any) => a.artifact_id);
    await note();
    expect(await ids()).toContain(ship);
    expect(await ids()).toContain(skin);
    expect(await ids()).not.toContain(spare);

    await age(scene);
    await note();
    for (const id of [ship, skin, scene]) expect(await ids()).not.toContain(id);
  });
});
