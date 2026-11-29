import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { artifactDir } from "./artifactStore";

// Fixed loopback ports from the sandbox-allowed range (5000-5999).
const PORT = 5320;
const RESTART_PORT = 5321;
const base = `http://127.0.0.1:${PORT}`;

// Hermetic: no embedding endpoint, no generation provider, no real network.
for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
delete process.env.OPENROUTER_API_KEY;

const artifactsDir = mkdtempSync(join(tmpdir(), "aurora-preview-index-"));
const server = createServer(PORT, { artifactsDir });

afterAll(() => {
  server.stop(true);
  rmSync(artifactsDir, { recursive: true, force: true });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);

async function callTool(origin: string, srv: ReturnType<typeof createServer>, name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  await srv.indexer!.idle();
  return (res.structuredContent as any).artifact_id as string;
}

const pushMd = (session_id: string, title: string, content: string) =>
  callTool(base, server, "push_markdown", { session_id, title, content });

const getStatus = async () => (await (await fetch(`${base}/api/preview/index`)).json()) as any;
const postReindex = () => fetch(`${base}/api/preview/index/reindex`, { method: "POST" });
const search = async (q: string) => ((await (await fetch(`${base}/api/preview/search?q=${q}`)).json()) as any).hits as any[];

/** Hold every unit of indexing work until released, so a run stays observable over HTTP. */
function gateIndexing() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const original = server.indexer!.indexArtifact.bind(server.indexer!);
  let calls = 0;
  server.indexer!.indexArtifact = async (s, a) => {
    calls++;
    await gate;
    return original(s, a);
  };
  return {
    calls: () => calls,
    release,
    restore: () => {
      server.indexer!.indexArtifact = original;
    },
  };
}

describe("GET /api/preview/index", () => {
  it("returns IndexStatus as JSON", async () => {
    const res = await fetch(`${base}/api/preview/index`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      state: "idle",
      total: 0,
      indexed: 0,
      embedded: 0,
      pending: 0,
      model: null,
      images: false,
      last_error: null,
    });
  });

  it("excludes audio and video from total", async () => {
    await pushMd("idx-types", "Doc", "quokka notes");
    await callTool(base, server, "push_audio", {
      session_id: "idx-types",
      title: "Song",
      source: { base64: PNG.toString("base64"), mime: "audio/mpeg" },
    });
    await callTool(base, server, "push_video", {
      session_id: "idx-types",
      title: "Clip",
      source: { base64: PNG.toString("base64"), mime: "video/mp4" },
    });
    const status = await getStatus();
    expect(status.total).toBe(1);
    expect(status.indexed).toBe(1);
  });
});

describe("POST /api/preview/index/reindex", () => {
  it("answers 202 with IndexStatus and brings the index in line: missing indexed, orphans removed", async () => {
    const missing = await pushMd("idx-r", "Missing", "wombat survey");
    const orphaned = await pushMd("idx-r", "Orphan", "wombat orphan");
    expect(await search("wombat")).toHaveLength(2);

    // simulate artifacts pushed before search existed, and one pruned straight off disk
    server.searchIndex!.removeArtifact("idx-r", missing);
    rmSync(artifactDir(artifactsDir, "idx-r", orphaned), { recursive: true, force: true });
    expect(await search("wombat")).toEqual([]);
    const before = await getStatus();
    expect(before.indexed).toBeLessThan(before.total);

    const res = await postReindex();
    expect(res.status).toBe(202);
    const body = (await res.json()) as any;
    expect(Object.keys(body).sort()).toEqual(
      ["embedded", "images", "indexed", "last_error", "model", "pending", "state", "total"]
    );
    await server.indexer!.idle();

    const after = await getStatus();
    expect(after.state).toBe("idle");
    expect(after.indexed).toBe(after.total);
    expect((await search("wombat")).map((h) => h.artifact_id)).toEqual([missing]);
    expect(server.searchIndex!.entries().map((e) => e.artifact_id)).not.toContain(orphaned);
  });

  it("is single-flight: a request while running answers 202 running and starts no second run", async () => {
    await pushMd("idx-sf", "One", "dingo one");
    await pushMd("idx-sf", "Two", "dingo two");
    const total = (await getStatus()).total;
    const { calls, release, restore } = gateIndexing();

    const first = await postReindex();
    expect(first.status).toBe(202);
    expect(((await first.json()) as any).state).toBe("running");
    const second = await postReindex();
    expect(second.status).toBe(202);
    expect(((await second.json()) as any).state).toBe("running");
    expect((await getStatus()).state).toBe("running");

    release();
    await server.indexer!.idle();
    restore();
    expect(calls()).toBe(total);
    expect((await getStatus()).state).toBe("idle");
  });

  it("rewrites nothing on a current index", async () => {
    await pushMd("idx-noop", "Steady", "heron steady");
    const original = server.searchIndex!.upsertArtifact.bind(server.searchIndex!);
    let rewrites = 0;
    server.searchIndex!.upsertArtifact = (doc) => {
      const wrote = original(doc);
      if (wrote) rewrites++;
      return wrote;
    };
    try {
      expect((await postReindex()).status).toBe(202);
      await server.indexer!.idle();
      expect(rewrites).toBe(0);
    } finally {
      server.searchIndex!.upsertArtifact = original;
    }
  });
});

describe("startup and MCP", () => {
  it("does not reindex at startup: a deleted index reads indexed 0 until Reindex is requested", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aurora-preview-index-restart-"));
    const origin = `http://127.0.0.1:${RESTART_PORT}`;
    try {
      let srv = createServer(RESTART_PORT, { artifactsDir: dir });
      await callTool(origin, srv, "push_markdown", { session_id: "r1", title: "A", content: "gazelle one" });
      await callTool(origin, srv, "push_markdown", { session_id: "r1", title: "B", content: "gazelle two" });
      srv.searchIndex!.close();
      srv.stop(true);
      rmSync(join(dir, ".index"), { recursive: true, force: true });

      srv = createServer(RESTART_PORT, { artifactsDir: dir });
      await srv.indexer!.idle();
      const status = (await (await fetch(`${origin}/api/preview/index`)).json()) as any;
      expect(status).toMatchObject({ state: "idle", total: 2, indexed: 0 });
      expect(((await (await fetch(`${origin}/api/preview/search?q=gazelle`)).json()) as any).hits).toEqual([]);

      expect((await fetch(`${origin}/api/preview/index/reindex`, { method: "POST" })).status).toBe(202);
      await srv.indexer!.idle();
      expect((await (await fetch(`${origin}/api/preview/index`)).json()) as any).toMatchObject({ total: 2, indexed: 2 });
      expect(((await (await fetch(`${origin}/api/preview/search?q=gazelle`)).json()) as any).hits).toHaveLength(2);
      srv.searchIndex!.close();
      srv.stop(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes neither Reindex nor index status as an MCP tool", async () => {
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((t) => t.name).filter((n) => /index/i.test(n))).toEqual([]);
  });
});
