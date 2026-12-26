// Upload links (spec #149, D2) at the main seam: the MCP surface and HTTP server
// against a real server with a temporary store, and the returned command run as is.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { PendingUploads, UPLOAD_TTL_MS } from "./pendingUploads";
import { binaryStl, glb, hdr } from "./tinyAssets";

const PORT = 5493;
const BASE = `http://127.0.0.1:${PORT}`;
const CAP = 2 * 1024 * 1024;
const LIMIT = 3;

for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;

let dir: string;
let store: string;
let server: ReturnType<typeof createServer>;
let clock = Date.now();
let uploads: PendingUploads;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "aurora-upload-"));
  store = join(dir, "store");
  // The server outlives the clock and the limit, so each test starts them afresh.
  server = createServer(PORT, {
    artifactsDir: store,
    sceneRenderer: null,
    mediaSizeCap: CAP,
    pendingUploads: {
      create: (push) => uploads.create(push),
      find: (token) => uploads.find(token),
      complete: (token) => uploads.complete(token),
    },
  });
});

beforeEach(() => {
  uploads = new PendingUploads({ now: () => clock, limit: LIMIT });
});

afterAll(() => {
  server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "upload-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
  try {
    const res = await client.callTool({ name, arguments: args });
    return { res, sc: res.structuredContent as any, text: (res.content as any[])[0]?.text as string };
  } finally {
    await client.close();
  }
}

const sid = () => `up-${crypto.randomUUID().slice(0, 8)}`;

async function link(extra: Record<string, unknown> = {}) {
  const session_id = (extra.session_id as string) ?? sid();
  const result = await call("push_asset", { session_id, title: "a cube", format: "glb", ...extra });
  return { ...result, session_id };
}

/**
 * Run a shell script in `cwd`. Its output goes to files: in a full test run,
 * reading a child's pipes from this process fails.
 */
async function shell(script: string, cwd: string) {
  const code = await Bun.spawn(["sh", "-c", `{ ${script}\n} >out 2>err`], { cwd }).exited;
  return { code, out: readFileSync(join(cwd, "out"), "utf8"), err: readFileSync(join(cwd, "err"), "utf8") };
}

/** Run the returned command as an agent would: from the folder holding the file. */
async function run(command: string, file: Uint8Array, name = "asset.glb") {
  const cwd = mkdtempSync(join(dir, "agent-"));
  writeFileSync(join(cwd, name), file);
  const { code, out } = await shell(command, cwd);
  return { code, body: out ? JSON.parse(out) : undefined };
}

const put = (url: string, body: Uint8Array) => fetch(url, { method: "PUT", body: new Uint8Array(body) });
const listed = async (session_id: string) => (await call("list_artifacts", { session_id })).sc?.artifacts ?? [];
const blob = async (session_id: string, artifact_id: string) =>
  Buffer.from(await (await fetch(`${BASE}/api/preview/sessions/${session_id}/artifacts/${artifact_id}/blob`)).arrayBuffer());
const sessionExists = (session_id: string) => existsSync(join(store, session_id));
/** Every file under the store, to show nothing was written. */
const stored = () => (existsSync(store) ? (readdirSync(store, { recursive: true }) as string[]).sort() : []);

/** A PUT with no Content-Length: curl sends what it reads from a pipe in chunks. */
async function chunked(url: string, total: number) {
  const script = `head -c ${total} /dev/zero | curl -sS -T - -w '%{http_code} %{size_upload}' '${url}'`;
  const { out } = await shell(script, mkdtempSync(join(dir, "agent-")));
  const [body = "", tail = ""] = out.split("\n");
  const [status, sent] = tail.split(" ").map(Number);
  return { status, sent, error: body ? (JSON.parse(body).error as string) : "" };
}

describe("push_asset without a source", () => {
  it("returns a link, its expiry and a command that stores the file", async () => {
    const before = stored();
    const { res, sc, text, session_id } = await link();
    expect(res.isError).toBeFalsy();
    expect(sc.upload_url).toStartWith(`${BASE}/upload/`);
    expect(sc.expires_at).toBe(new Date(clock + UPLOAD_TTL_MS).toISOString());
    expect(sc.command).toBe(`curl --fail-with-body -sS -T 'asset.glb' '${sc.upload_url}'`);
    for (const part of [sc.upload_url, sc.expires_at, sc.command]) expect(text).toContain(part);
    // Nothing is stored until the file arrives.
    expect(stored()).toEqual(before);

    const done = await run(sc.command, glb());
    expect(done.code).toBe(0);
    expect(done.body).toMatchObject({ session_id, created: true, deep_link: `${BASE}/s/${session_id}` });
    expect(await listed(session_id)).toMatchObject([
      { artifact_id: done.body.artifact_id, type: "asset", format: "glb", up: "y", title: "a cube" },
    ]);
    expect((await blob(session_id, done.body.artifact_id)).equals(glb())).toBe(true);
  });

  it("builds the link on the public URL, as deep links are", async () => {
    const config = process.env.AURORA_GENERATION_CONFIG;
    const path = join(dir, "generation.json");
    writeFileSync(path, JSON.stringify({ publicUrl: "https://aurora.example/base/" }));
    process.env.AURORA_GENERATION_CONFIG = path;
    try {
      expect((await link()).sc.upload_url).toStartWith("https://aurora.example/base/upload/");
    } finally {
      if (config === undefined) delete process.env.AURORA_GENERATION_CONFIG;
      else process.env.AURORA_GENERATION_CONFIG = config;
    }
  });

  it("keeps up, description and the session title for the upload, and announces it", async () => {
    const { sc, session_id } = await link({ format: "stl", up: "z", description: "a gear", session_title: "Gears" });
    const events: any[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((open) => (socket.onopen = open));
    socket.onmessage = (event) => events.push(JSON.parse(String(event.data)));
    const done = await run(sc.command, binaryStl(), "asset.stl");
    await Bun.sleep(50);
    socket.close();
    expect(events).toEqual([{ event: "pushed", session_id, artifact_id: done.body.artifact_id }]);
    expect(await listed(session_id)).toMatchObject([{ up: "z", description: "a gear" }]);
    const sessions = (await call("list_sessions", { limit: 200 })).sc.sessions;
    expect(sessions.find((s: any) => s.session_id === session_id).title).toBe("Gears");
  });

  it("refuses bad details at once, giving no link", async () => {
    for (const extra of [{ format: "hdr", up: "z" }, { artifact_id: "../x" }, { session_id: "a b" }]) {
      const { res, sc } = await link(extra);
      expect(res.isError).toBe(true);
      expect(sc?.upload_url).toBeUndefined();
    }
  });

  it("prints why a file is refused, and takes a good one on the same link", async () => {
    const { sc, session_id } = await link();
    const bad = await run(sc.command, Buffer.from("hello"));
    expect(bad.code).not.toBe(0);
    expect(bad.body.error).toMatch(/Not a \.glb file.*Nothing was stored/);
    expect(sessionExists(session_id)).toBe(false);

    const good = await run(sc.command, glb());
    expect(good.code).toBe(0);
    expect(await listed(session_id)).toHaveLength(1);
  });

  it("refuses a link that has been used", async () => {
    const { sc, session_id } = await link();
    expect((await run(sc.command, glb())).code).toBe(0);
    const again = await run(sc.command, glb());
    expect(again.code).not.toBe(0);
    expect(again.body.error).toContain("push_asset");
    expect(await listed(session_id)).toHaveLength(1);
  });

  it("stores one artifact when two uploads race for a link", async () => {
    const { sc, session_id } = await link();
    const statuses = (await Promise.all([put(sc.upload_url, glb()), put(sc.upload_url, glb())])).map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(await listed(session_id)).toHaveLength(1);
  });

  it("refuses a link after 10 minutes, and takes it just before", async () => {
    expect(UPLOAD_TTL_MS).toBe(600_000);
    const late = await link();
    const early = await link();
    clock += UPLOAD_TTL_MS - 1;
    expect((await put(early.sc.upload_url, glb())).status).toBe(201);
    clock += 1;
    const refused = await run(late.sc.command, glb());
    expect(refused.code).not.toBe(0);
    expect(refused.body.error).toContain("expired");
    expect(sessionExists(late.session_id)).toBe(false);
  });

  it("limits how many links wait at once, freeing room on success and expiry", async () => {
    const first = await link();
    for (let i = 1; i < LIMIT; i++) await link();
    const full = await link();
    expect(full.res.isError).toBe(true);
    expect(full.text).toContain(`${LIMIT} upload links are already waiting`);
    expect((await put(first.sc.upload_url, glb())).status).toBe(201);
    expect((await link()).res.isError).toBeFalsy();
    expect((await link()).res.isError).toBe(true);
    clock += UPLOAD_TTL_MS;
    expect((await link()).res.isError).toBeFalsy();
  });

  it("refuses an upload over the cap, with and without a declared length", async () => {
    const { sc, session_id } = await link();
    const before = stored();

    const declared = await run(sc.command, Buffer.alloc(CAP + 1));
    expect(declared.code).not.toBe(0);
    expect(declared.body.error).toContain("2 MiB cap");

    // Refused while the body is still arriving, so it was never all held.
    const endless = await chunked(sc.upload_url, 20 * CAP);
    expect(endless.status).toBe(413);
    expect(endless.error).toContain("2 MiB cap");
    expect(endless.sent).toBeLessThan(4 * CAP);

    expect(stored()).toEqual(before);
    expect((await run(sc.command, glb())).code).toBe(0);
    expect(await listed(session_id)).toHaveLength(1);
  });

  it("takes a file of exactly the cap without a declared length", async () => {
    const { sc } = await link();
    const accepted = await chunked(sc.upload_url, CAP);
    // Read whole, then judged by the asset check rather than the cap.
    expect(accepted.status).toBe(422);
  });

  it("replaces the asset named when the link was asked for", async () => {
    const first = await link({ format: "hdr" });
    const made = await run(first.sc.command, hdr(), "asset.hdr");
    const second = await link({ session_id: first.session_id, artifact_id: made.body.artifact_id });
    const replaced = await run(second.sc.command, glb());
    expect(replaced.body).toMatchObject({ artifact_id: made.body.artifact_id, created: false });
    expect(await listed(first.session_id)).toMatchObject([{ format: "glb" }]);
    expect((await blob(first.session_id, made.body.artifact_id)).equals(glb())).toBe(true);
  });
});
