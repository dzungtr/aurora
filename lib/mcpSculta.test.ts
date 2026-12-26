// Sculta models (spec #149, D10–D12) at the main seam: the MCP surface and HTTP
// server against a real server with a temporary store, with real small builds.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import installed from "../node_modules/sculta-3d/package.json";
import pkg from "../package.json";
import { createServer } from "../server";
import { buildSculta } from "./scultaBuilder";
import { glb } from "./tinyAssets";

const PORT = 5521;
const SLOW_PORT = 5522;
const BASE = `http://127.0.0.1:${PORT}`;
const LIMIT_MS = 1500;
const SOURCE_CAP = 256 * 1024;

const TWO_PARTS = "# a box with a lid é→\nbody = box(1, 1, 1)\nlid = box(1, 1, 0.2, at=(0, 0, 2))\n";
const ONE_PART = "cube = box(1, 1, 1)\n";
const BROKEN = "body = box(1, 1, 1)\nlid = box(1, 1,";
/** Booleans chained on one part: far longer than any limit here, in bounded memory. */
const RUNAWAY = "p = sphere(1,segs=96,rings=48) | cut(sphere(1,segs=96,rings=48), at=(0.7,0.31,0.23))\n".repeat(2000);

for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;

let dir: string;
let server: ReturnType<typeof createServer>;
let slow: ReturnType<typeof createServer>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "aurora-sculta-"));
  server = createServer(PORT, { artifactsDir: join(dir, "store"), sceneRenderer: null, scultaBuildLimitMs: LIMIT_MS });
  // Longer than Bun's 10 s idle timeout.
  slow = createServer(SLOW_PORT, { artifactsDir: join(dir, "slow"), sceneRenderer: null, scultaBuildLimitMs: 12_000 });
});

afterAll(() => {
  server?.stop(true);
  slow?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>, base = BASE) {
  const client = new Client({ name: "sculta-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  try {
    const res = await client.callTool({ name, arguments: args });
    const texts = (res.content as any[]).map((block) => block.text as string);
    return { res, sc: res.structuredContent as any, text: texts[0]!, texts };
  } finally {
    await client.close();
  }
}

const sid = () => `sc-${crypto.randomUUID().slice(0, 8)}`;
function onDisk(source: string | Uint8Array, name = "model.sculta") {
  const path = join(dir, `${crypto.randomUUID()}-${name}`);
  writeFileSync(path, source);
  return { path };
}
async function push(source: string | Uint8Array, extra: Record<string, unknown> = {}, base = BASE) {
  const session_id = (extra.session_id as string) ?? sid();
  const result = await call(
    "push_asset",
    { session_id, title: "a model", format: "sculta", source: onDisk(source), ...extra },
    base
  );
  return { ...result, session_id };
}
const listed = async (session_id: string) => (await call("list_artifacts", { session_id })).sc?.artifacts ?? [];
const read = (session_id: string, artifact_id: string) => call("read_artifact", { session_id, artifact_id });
const builtGlb = async (session_id: string, artifact_id: string) =>
  Buffer.from(await (await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts/${artifact_id}/blob`)).arrayBuffer());

/** The JSON chunk of a .glb. */
const gltf = (data: Buffer) => JSON.parse(data.toString("utf8", 20, 20 + data.readUInt32LE(12)));

async function link(base = BASE) {
  const session_id = sid();
  const { sc } = await call("push_asset", { session_id, title: "a model", format: "sculta" }, base);
  return { session_id, ...(sc as { upload_url: string; command: string }) };
}

/** Run the returned command as an agent would, on a file beside it. */
async function curl(command: string, source: string) {
  const cwd = mkdtempSync(join(dir, "agent-"));
  writeFileSync(join(cwd, "asset.sculta"), source);
  const code = await Bun.spawn(["sh", "-c", `${command} >out 2>err`], { cwd }).exited;
  return { code, body: JSON.parse(readFileSync(join(cwd, "out"), "utf8")) };
}

describe("push_asset with Sculta source", () => {
  it("builds every named part and stores the .glb as the model to show", async () => {
    const { res, sc, session_id } = await push(TWO_PARTS);
    expect(res.isError).toBeFalsy();
    const built = await builtGlb(session_id, sc.artifact_id);
    expect(built.toString("latin1", 0, 4)).toBe("glTF");
    expect(gltf(built).nodes.map((node: any) => node.name)).toEqual(["body", "lid"]);
    expect(await listed(session_id)).toMatchObject([
      { type: "asset", format: "glb", up: "y", mime: "model/gltf-binary", size: built.length },
    ]);
  });

  it("reads the source back byte for byte, then the Sculta version and how to rebuild", async () => {
    const source = `# ${"é→".repeat(20_000)}\r\n${ONE_PART}`;
    const { sc, session_id } = await push(source);
    const { res, texts, sc: readSc } = await read(session_id, sc.artifact_id);
    expect(res.isError).toBeFalsy();
    expect(texts).toHaveLength(2);
    expect(Buffer.from(texts[0]!).equals(Buffer.from(source))).toBe(true);
    expect(texts[1]).toContain(`sculta-3d ${installed.version}`);
    expect(texts[1]).toContain("sculta eval --scene model.sculta --out model.glb");
    // Clients that only read structuredContent get the source without notes in it.
    expect(readSc.text).toBe(source);
    expect(readSc.sculta).toEqual({
      version: installed.version,
      rebuild_command: "sculta eval --scene model.sculta --out model.glb",
    });
  });

  it("names the scenes that use it", async () => {
    const { sc, session_id } = await push(ONE_PART);
    const scene = await call("push_scene", {
      session_id,
      title: "a scene",
      code: "export default function () { return { renderAt() {}, duration: 0 }; }",
      assets: { model: sc.artifact_id },
    });
    expect(scene.res.isError).toBeFalsy();
    const done = await read(session_id, sc.artifact_id);
    expect(done.texts[1]).toContain(scene.sc.artifact_id);
    expect(done.sc.sculta.used_by).toEqual([{ artifact_id: scene.sc.artifact_id, title: "a scene" }]);
  });

  it("replaces a model, and a plain file replacing it leaves no source behind", async () => {
    const { sc, session_id } = await push(TWO_PARTS);
    const again = await push(ONE_PART, { session_id, artifact_id: sc.artifact_id });
    expect(again.sc).toMatchObject({ artifact_id: sc.artifact_id, created: false });
    expect((await read(session_id, sc.artifact_id)).text).toBe(ONE_PART);
    expect(gltf(await builtGlb(session_id, sc.artifact_id)).nodes).toHaveLength(1);

    const plain = await call("push_asset", {
      session_id, artifact_id: sc.artifact_id, title: "a cube", format: "glb", source: onDisk(glb(), "a.glb"),
    });
    expect(plain.res.isError).toBeFalsy();
    const done = await read(session_id, sc.artifact_id);
    expect(done.texts).toHaveLength(1);
    expect(done.text).toContain("format: .glb");
    expect(done.sc.sculta).toBeUndefined();
    const sourceFile = join(dir, "store", "sessions", session_id, "artifacts", sc.artifact_id, "source.sculta");
    expect(existsSync(sourceFile)).toBe(false);
  });

  it("is found by its title and description, never by its source", async () => {
    const word = `w${crypto.randomUUID().slice(0, 8)}`;
    const hidden = `h${crypto.randomUUID().slice(0, 8)}`;
    const { sc, session_id } = await push(`# ${hidden}\n${ONE_PART}`, { title: word, description: "a small cube" });
    await server.indexer!.idle();
    const find = async (query: string) =>
      (await call("search_artifacts", { query, session_id, type: "asset" })).sc.hits;
    expect(await find(word)).toMatchObject([{ artifact_id: sc.artifact_id }]);
    expect(await find(hidden)).toEqual([]);
  });

  it("refuses source that does not build, with Sculta's message and its line, and stores nothing", async () => {
    const { res, text, session_id } = await push(BROKEN);
    expect(res.isError).toBe(true);
    expect(text).toContain("line 2: expected");
    expect(text).toContain("Nothing was stored.");
    expect(await listed(session_id)).toEqual([]);
  });

  it.each([
    ["an identifier", "API_KEY=sk-SECRET\n", "line 1: unknown identifier."],
    ["a string", "a = box(1,1,1) 'SECRET' 'x'\n", "line 1: unexpected string."],
    ["a function name", "SECRET(1)\n", "line 1: unknown function."],
    ["an operation name", "a = box(1,1,1) | SECRET(1)\n", "line 1: unknown pipeline op."],
    ["part names", 'SECRET = box(1,1,1)\ndel("gone")\n', "line 2: unknown part."],
    ["a fix: hint's copy of the line", "SECRETA = box(1,1,1) | fillet(5)  # SECRETB\n", "line 1: unknown pipeline op."],
  ])("quotes no %s from a file it read itself", async (_, source, message) => {
    for (const from of [{ path: onDisk(source).path }, { url: `data:text/plain,${encodeURIComponent(source)}` }]) {
      const { res, text } = await push(ONE_PART, { source: from });
      expect(res.isError).toBe(true);
      expect(text).toContain(message);
      expect(text).not.toContain("SECRET");
      expect(text).toContain("upload link");
    }
  });

  it("quotes the source to whoever sent it to an upload link", async () => {
    const { upload_url } = await link();
    const res = await fetch(upload_url, { method: "PUT", body: "box_of_mine\n" });
    expect(((await res.json()) as any).error).toContain("unknown identifier 'box_of_mine'");
  });

  it("keeps the model it would have replaced when the build fails", async () => {
    const { sc, session_id } = await push(ONE_PART);
    const before = await builtGlb(session_id, sc.artifact_id);
    expect((await push(BROKEN, { session_id, artifact_id: sc.artifact_id })).res.isError).toBe(true);
    expect((await read(session_id, sc.artifact_id)).text).toBe(ONE_PART);
    expect((await builtGlb(session_id, sc.artifact_id)).equals(before)).toBe(true);
  });

  it.each(["load", "import", "include", "load_csv", "load_json", "load_scene", "load_solid"])(
    "refuses %s() of a file on the server",
    async (fn) => {
      const secret = onDisk("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "secret.obj").path;
      const { res, session_id } = await push(`a = ${fn}(${JSON.stringify(secret)})\nb = box(1, 1, 1)\n`);
      expect(res.isError).toBe(true);
      expect(await listed(session_id)).toEqual([]);
    }
  );

  it("refuses source with nothing to build", async () => {
    const { res, text } = await push("# only a comment\n");
    expect(res.isError).toBe(true);
    expect(text).toContain("empty scene");
  });

  it("takes source of 256 KiB and refuses one byte more", async () => {
    const sized = (length: number) => `${ONE_PART}#${"x".repeat(length - ONE_PART.length - 1)}`;
    expect((await push(sized(SOURCE_CAP))).res.isError).toBeFalsy();
    const over = await push(sized(SOURCE_CAP + 1));
    expect(over.res.isError).toBe(true);
    expect(over.text).toContain("256 KiB");
    expect(await listed(over.session_id)).toEqual([]);
  });

  it("refuses source that is not UTF-8 text", async () => {
    const { res, text } = await push(Buffer.from([0x23, 0x20, 0xff, 0xfe]));
    expect(res.isError).toBe(true);
    expect(text).toContain("UTF-8");
  });

  it("refuses up", async () => {
    const { res, text, session_id } = await push(ONE_PART, { up: "z" });
    expect(res.isError).toBe(true);
    expect(text).toContain("up");
    expect(await listed(session_id)).toEqual([]);
  });

  it("explains Sculta source in the tool description", async () => {
    const client = new Client({ name: "sculta-test", version: "0.0.1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
    const { tools } = await client.listTools();
    await client.close();
    const description = tools.find((tool) => tool.name === "push_asset")!.description!;
    for (const part of ["sculta", "256 KiB", "load()", "10 s", "read_artifact"]) expect(description).toContain(part);
  });
});

/** The build processes this test process still has. */
async function builds() {
  const out = join(dir, "pgrep");
  await Bun.spawn(["sh", "-c", `pgrep -P ${process.pid} -f -- '[-]-sculta-build' >'${out}'`]).exited;
  return readFileSync(out, "utf8").trim();
}

describe("Sculta build limits", () => {
  it("stops an overlong build, answers other requests meanwhile and builds the next one", async () => {
    const started = performance.now();
    const pushing = push(RUNAWAY);
    let settled = false;
    void pushing.finally(() => (settled = true));
    await Bun.sleep(400);
    expect(await builds()).not.toBe("");
    expect((await fetch(`${BASE}/api/preview/sessions`)).status).toBe(200);
    expect(settled).toBe(false);
    const { res, text, session_id } = await pushing;
    expect(performance.now() - started).toBeLessThan(LIMIT_MS + 3000);
    expect(res.isError).toBe(true);
    expect(text).toContain("ran longer than 1.5 seconds");
    expect(await listed(session_id)).toEqual([]);

    // Nothing is left running the script.
    expect(await builds()).toBe("");

    expect((await push(ONE_PART)).res.isError).toBeFalsy();
  });

  it("runs one build at a time", async () => {
    const started = performance.now();
    const results = await Promise.all([push(RUNAWAY), push(RUNAWAY)]);
    expect(performance.now() - started).toBeGreaterThan(2 * LIMIT_MS);
    for (const { res } of results) expect(res.isError).toBe(true);
  });
});

/** Many dense parts: about a GiB of memory if left to finish. */
const HUNGRY = Array.from({ length: 1500 }, (_, i) => `p${i} = sphere(1,segs=256,rings=256)`).join("\n");

describe("the Sculta builder", () => {
  it("refuses a model over the size cap", async () => {
    const build = await buildSculta(ONE_PART, { sizeCap: 100 });
    expect(build).toEqual({ ok: false, message: expect.stringContaining("over the 100 byte cap") });
  });

  // Only Linux, where aurora's container runs, has /proc to watch.
  it.skipIf(process.platform !== "linux")("stops a build that takes too much memory", async () => {
    const build = await buildSculta(HUNGRY, { memoryCap: 200 * 1024 * 1024 });
    expect(build).toEqual({ ok: false, message: expect.stringContaining("200 MiB of memory") });
    expect(await builds()).toBe("");
  });
});

describe("an upload link for Sculta source", () => {
  it("prints why the build failed and takes the fixed source on the same link", async () => {
    const { session_id, command } = await link();
    expect(command).toContain("asset.sculta");
    const failed = await curl(command, BROKEN);
    expect(failed.code).not.toBe(0);
    expect(failed.body.error).toContain("line 2: expected");
    expect(await listed(session_id)).toEqual([]);

    const done = await curl(command, ONE_PART);
    expect(done.code).toBe(0);
    expect((await read(session_id, done.body.artifact_id)).text).toBe(ONE_PART);
  });

  it("applies the 256 KiB limit", async () => {
    const { upload_url } = await link();
    const res = await fetch(upload_url, { method: "PUT", body: `${ONE_PART}#${"x".repeat(SOURCE_CAP)}` });
    expect(res.status).toBe(422);
    expect(((await res.json()) as any).error).toContain("256 KiB");
  });

  it("answers both ways in after a build longer than Bun's idle timeout", async () => {
    const base = `http://127.0.0.1:${SLOW_PORT}`;
    const { command } = await link(base);
    const [uploaded, called] = await Promise.all([curl(command, RUNAWAY), push(RUNAWAY, {}, base)]);
    expect(uploaded.body.error).toContain("ran longer than 12 seconds");
    expect(called.text).toContain("ran longer than 12 seconds");
  }, 40_000);
});

describe("sculta-3d", () => {
  it("is pinned exactly", () => {
    expect(pkg.dependencies["sculta-3d"]).toBe(installed.version);
  });

  it("has its GPL licence text served by aurora", async () => {
    const res = await fetch(`${BASE}/licenses/sculta-3d`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("GNU GENERAL PUBLIC LICENSE");
    expect(text).toContain("END OF TERMS AND CONDITIONS");
  });
});
