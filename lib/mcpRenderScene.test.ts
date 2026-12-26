import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { ArtifactStore } from "./artifactStore";
import type { AssetFormat } from "./assetCheck";
import { modelViewerSource } from "./modelViewerSource";
import { binaryStl, glb, hdr, obj, ply, png } from "./tinyAssets";
import {
  BrowserUnavailableError,
  InvalidTimesError,
  type RenderRequest,
  type RenderResult,
  type SceneRenderer,
} from "./sceneRenderer";

for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;
delete process.env.AURORA_BROWSER_URL;

const SCENE = "export const duration = 10;\nexport default function () {}\n";
const PNG = Buffer.from("png bytes").toString("base64");

let outcome: RenderResult | Error;
let seen: { code: string; request: RenderRequest }[] = [];
const fake: SceneRenderer = async (code, request) => {
  seen.push({ code, request });
  if (outcome instanceof Error) throw outcome;
  return outcome;
};

const dirs: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];

function start(port: number, sceneRenderer?: SceneRenderer | null) {
  const artifactsDir = mkdtempSync(join(tmpdir(), "aurora-mcp-render-"));
  dirs.push(artifactsDir);
  servers.push(createServer(port, { artifactsDir, sceneRenderer }));
  return { base: `http://127.0.0.1:${port}`, artifactsDir };
}

let on: ReturnType<typeof start>;
let off: ReturnType<typeof start>;

beforeAll(() => {
  on = start(5461, fake);
  off = start(5462);
});

afterAll(() => {
  for (const server of servers) server.stop(true);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function withClient<T>(base: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "render-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

const tools = async (base: string) => (await withClient(base, (c) => c.listTools())).tools;

async function call(name: string, args: Record<string, unknown>, base = on.base) {
  const res = await withClient(base, (client) => client.callTool({ name, arguments: args }));
  const content = res.content as any[];
  return { res, content, text: content[0]?.text as string, sc: res.structuredContent as any };
}

async function pushed() {
  const session_id = `r-${crypto.randomUUID().slice(0, 8)}`;
  const { sc } = await call("push_scene", { session_id, title: "s", code: SCENE });
  return { session_id, artifact_id: sc.artifact_id as string };
}

/** Every file in the store with its modification time, apart from the search index. */
const stored = (dir: string) =>
  [...new Bun.Glob("sessions/**/*").scanSync(dir)].sort().map((p) => `${p}@${statSync(join(dir, p)).mtimeMs}`);

describe("without a browser", () => {
  it("does not list render_scene, and push_scene does not name it", async () => {
    const listed = await tools(off.base);
    expect(listed.map((t) => t.name)).not.toContain("render_scene");
    expect(listed.find((t) => t.name === "push_scene")!.description).not.toContain("render_scene");
    const { text } = await call("push_scene", { session_id: "a", title: "s", code: SCENE }, off.base);
    expect(text).not.toContain("render_scene");
    expect(text).toContain("no visual check is available");
  });
});

describe("AURORA_BROWSER_URL", () => {
  it("lists render_scene when it is set at server start", async () => {
    process.env.AURORA_BROWSER_URL = "http://127.0.0.1:1";
    const { base } = start(5463);
    delete process.env.AURORA_BROWSER_URL;
    expect((await tools(base)).map((t) => t.name)).toContain("render_scene");
    const session_id = "env";
    const artifact_id = (await call("push_scene", { session_id, title: "s", code: SCENE }, base)).sc.artifact_id;
    const { res, text } = await call("render_scene", { session_id, artifact_id }, base);
    expect(res.isError).toBe(true);
    expect(text).toContain("unreachable");
  });
});

describe("render_scene", () => {
  it("is listed with its inputs, and push_scene names it as the next step", async () => {
    const listed = await tools(on.base);
    const render = listed.find((t) => t.name === "render_scene")!;
    expect(Object.keys(render.inputSchema.properties!).sort()).toEqual(
      ["artifact_id", "camera", "height", "session_id", "times", "width"]
    );
    expect(listed.find((t) => t.name === "push_scene")!.description).toContain("render_scene");
    const { text } = await call("push_scene", { session_id: "n", title: "s", code: SCENE });
    expect(text).toContain("has not been rendered");
    expect(text).toContain("render_scene");
  });

  it("returns one labelled PNG per still, with the stored code and the default size", async () => {
    const ref = await pushed();
    outcome = { status: "ok", errors: [], stills: [{ t: 0, png: PNG }, { t: 5, png: PNG }] };
    seen = [];
    const before = stored(on.artifactsDir);
    const { res, content } = await call("render_scene", ref);
    expect(res.isError).toBeFalsy();
    expect(seen).toEqual([{ code: SCENE, request: { times: undefined, width: 768, height: 432 } }]);
    expect(content).toEqual([
      { type: "text", text: "Status: ok" },
      { type: "text", text: "Still at t=0s:" },
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "text", text: "Still at t=5s:" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ]);
    expect(stored(on.artifactsDir)).toEqual(before);
  });

  it("passes a named view or an exact position and target to the renderer", async () => {
    const ref = await pushed();
    outcome = { status: "ok", errors: [], stills: [] };
    const cameras = ["scene", "front", "side", "top", { position: [1, 2.5, -3], target: [0, 1, 0] }];
    seen = [];
    for (const camera of cameras) expect((await call("render_scene", { ...ref, camera })).res.isError).toBeFalsy();
    expect(seen.map((s) => s.request.camera)).toEqual(cameras as any);
  });

  it("rejects a camera that is not a view or a position and target, without rendering", async () => {
    const ref = await pushed();
    seen = [];
    for (const camera of [
      "back",
      {},
      { position: [1, 2, 3] },
      { target: [0, 0, 0] },
      { position: [1, 2], target: [0, 0, 0] },
      { position: [1, 2, 3, 4], target: [0, 0, 0] },
      { position: [1, 2, "3"], target: [0, 0, 0] },
      { position: [1, 2, 3], target: [0, 0, 0], fov: 20 },
      { position: [1, 2, 3], target: [1, 2, 3] },
    ]) {
      expect((await call("render_scene", { ...ref, camera })).res.isError).toBe(true);
    }
    expect(seen).toEqual([]);
  });

  it("returns the stills that succeeded along with every error and its time", async () => {
    const ref = await pushed();
    outcome = {
      status: "error",
      stills: [{ t: 0, png: PNG }],
      errors: [{ t: 5, message: "boom" }, { t: 9, message: "bang" }],
    };
    const { content, text } = await call("render_scene", { ...ref, times: [0, 5, 9], width: 1280, height: 1280 });
    expect(text).toBe("Status: error\n- t=5s: boom\n- t=9s: bang");
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
  });

  it("reports a load error without a time, and a timeout", async () => {
    const ref = await pushed();
    outcome = { status: "error", stills: [], errors: [{ message: "no such export" }] };
    expect((await call("render_scene", ref)).text).toBe("Status: error\n- while loading: no such export");
    outcome = { status: "timeout", stills: [], errors: [{ message: "The scene did not finish." }] };
    expect((await call("render_scene", ref)).text).toBe("Status: timeout\n- while loading: The scene did not finish.");
  });

  it("gives an unreachable browser its own tool error", async () => {
    const ref = await pushed();
    outcome = new BrowserUnavailableError("The rendering browser is unreachable.");
    const { res, text } = await call("render_scene", ref);
    expect(res.isError).toBe(true);
    expect(text).toBe("The rendering browser is unreachable.");
  });

  it("rejects times outside the scene", async () => {
    const ref = await pushed();
    outcome = new InvalidTimesError("times must be from 0 to 10 s");
    const { res, text } = await call("render_scene", { ...ref, times: [11] });
    expect(res.isError).toBe(true);
    expect(text).toContain("from 0 to 10");
  });

  it("rejects bad input and anything that is not a scene or a model, without rendering", async () => {
    const ref = await pushed();
    const note = await call("push_markdown", { session_id: ref.session_id, title: "m", content: "hi" });
    seen = [];
    for (const args of [
      { ...ref, times: [] },
      { ...ref, times: [0, 1, 2, 3, 4, 5, 6] },
      { ...ref, times: [-1] },
      { ...ref, width: 1281 },
      { ...ref, height: 1281 },
      { ...ref, width: 0 },
      { ...ref, artifact_id: "nope" },
      { ...ref, artifact_id: note.sc.artifact_id },
    ]) {
      expect((await call("render_scene", args)).res.isError).toBe(true);
    }
    expect(seen).toEqual([]);
  });
});

const pushAsset = async (session_id: string, format: AssetFormat, bytes: Uint8Array, up?: "y" | "z") =>
  (await new ArtifactStore(on.artifactsDir).pushAsset({ session_id, title: format, format, bytes, up })).artifact
    .artifact_id;

const remove = (session_id: string, id: string) =>
  fetch(`${on.base}/api/preview/sessions/${session_id}/artifacts/${id}`, { method: "DELETE" });

/** What reached the renderer for the last call, with each asset's bytes made comparable. */
const delivered = async () =>
  Object.fromEntries(
    Object.entries(await seen.at(-1)!.request.assets!()).map(([name, file]) => [
      name,
      file && { mime: file.mime, bytes: Buffer.from(file.bytes).toString("base64") },
    ])
  );
const file = (mime: string, bytes: Buffer) => ({ mime, bytes: bytes.toString("base64") });

describe("render_scene of a model", () => {
  it("says it takes scenes and models", async () => {
    const render = (await tools(on.base)).find((t) => t.name === "render_scene")!;
    expect(render.description).toContain("model");
    expect(render.description).toContain("hdr");
    expect((render.inputSchema.properties!.artifact_id as any).description).toContain("model");
  });

  it.each([
    ["glb", glb(), "model/gltf-binary", "y"],
    ["stl", binaryStl(), "model/stl", "z"],
    ["obj", obj(), "model/obj", "y"],
    ["ply", ply(), "model/ply", "z"],
  ] as const)("renders a .%s in the model viewer with its up axis", async (format, bytes, mime, up) => {
    const session_id = `m-${format}`;
    const artifact_id = await pushAsset(session_id, format, bytes, up);
    outcome = { status: "ok", errors: [], stills: [{ t: 0, png: PNG }] };
    seen = [];
    const { res, content } = await call("render_scene", { session_id, artifact_id, camera: "top" });
    expect(res.isError).toBeFalsy();
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.code).toBe(modelViewerSource(format, up));
    expect(seen[0]!.request.camera).toBe("top");
    expect(await delivered()).toEqual({ model: file(mime, bytes) });
  });

  it("renders a Sculta model from its built .glb", async () => {
    const source = join(on.artifactsDir, "cube.sculta");
    writeFileSync(source, "cube = box(1, 1, 1)\n");
    const session_id = "m-sculta";
    const { sc } = await call("push_asset", { session_id, title: "cube", format: "sculta", source: { path: source } });
    outcome = { status: "ok", errors: [], stills: [{ t: 0, png: PNG }] };
    seen = [];
    expect((await call("render_scene", { session_id, artifact_id: sc.artifact_id })).res.isError).toBeFalsy();
    expect(seen[0]!.code).toBe(modelViewerSource("glb", "y"));
    const built = (await new ArtifactStore(on.artifactsDir).assetFile(session_id, sc.artifact_id))!;
    expect(await delivered()).toEqual({ model: file("model/gltf-binary", Buffer.from(built.bytes)) });
  });

  it("refuses an .hdr, saying how to use it, without rendering", async () => {
    const artifact_id = await pushAsset("m-hdr", "hdr", hdr());
    seen = [];
    const { res, text } = await call("render_scene", { session_id: "m-hdr", artifact_id });
    expect(res.isError).toBe(true);
    expect(text).toContain(".hdr");
    expect(text).toContain("push_scene");
    expect(seen).toEqual([]);
  });
});

describe("render_scene of a scene with assets", () => {
  const pushWith = async (session_id: string, assets: Record<string, string>) => {
    const pushed = await call("push_scene", { session_id, title: "s", code: SCENE, assets });
    expect(pushed.text).toContain("Call render_scene");
    return { session_id, artifact_id: pushed.sc.artifact_id as string };
  };

  it("delivers every declared asset, images too", async () => {
    const ship = await pushAsset("with", "glb", glb());
    const texture = png(0, 0, 255);
    const skin = (
      await call("push_image", {
        session_id: "with",
        title: "skin",
        source: { base64: texture.toString("base64"), mime: "image/png" },
      })
    ).sc.artifact_id as string;
    const ref = await pushWith("with", { ship, skin });
    outcome = { status: "ok", errors: [], stills: [] };
    seen = [];
    expect((await call("render_scene", ref)).res.isError).toBeFalsy();
    expect(seen[0]!.code).toBe(SCENE);
    expect(await delivered()).toEqual({ ship: file("model/gltf-binary", glb()), skin: file("image/png", texture) });
  });

  it("declares a deleted asset as gone, so that the scene reports it", async () => {
    const ship = await pushAsset("gone", "glb", glb());
    const ref = await pushWith("gone", { ship });
    await remove("gone", ship);
    outcome = { status: "error", stills: [], errors: [{ message: 'The asset "ship" is missing' }] };
    seen = [];
    const { res, text } = await call("render_scene", ref);
    expect(res.isError).toBeFalsy();
    expect(text).toContain('The asset "ship" is missing');
    expect(await delivered()).toEqual({ ship: null });
  });
});
