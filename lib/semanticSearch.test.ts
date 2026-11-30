import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import type { EmbeddingConfig } from "./embeddingClient";
import { startFakeEmbeddingEndpoint } from "./fakeEmbeddingEndpoint";

// Fixed loopback ports from the sandbox-allowed range (5000-5999).
const FAKE_PORT = 5332;
const PORT = 5333;
const base = `http://127.0.0.1:${PORT}`;

// Hermetic: every embedding endpoint here is the fake; never a real provider.
function scrubEnv() {
  for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
  delete process.env.OPENROUTER_API_KEY;
}
scrubEnv();

const fake = startFakeEmbeddingEndpoint(FAKE_PORT, {
  topics: [
    ["retention", "how long are items kept", "pruned"],
    ["billing", "invoice"],
  ],
});
afterAll(() => fake.stop());

type Server = ReturnType<typeof createServer>;
const dirs: string[] = [];
const servers: Server[] = [];

function boot(embedding: EmbeddingConfig | null, dir?: string): Server {
  const artifactsDir = dir ?? mkdtempSync(join(tmpdir(), "aurora-semantic-"));
  if (!dirs.includes(artifactsDir)) dirs.push(artifactsDir);
  const server = createServer(PORT, { artifactsDir, embedding });
  servers.push(server);
  return server;
}

function shutdown(server: Server) {
  server.searchIndex?.close();
  server.stop(true);
  servers.splice(servers.indexOf(server), 1);
}

beforeEach(() => {
  scrubEnv();
  fake.reset();
});
afterEach(() => {
  while (servers.length) shutdown(servers[0]!);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function mcp(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "semantic-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  return res;
}

/** Push markdown through MCP and return its id; does not wait for the indexer. */
async function pushMd(session_id: string, title: string, content: string, extra: Record<string, unknown> = {}) {
  const res = await mcp("push_markdown", { session_id, title, content, ...extra });
  expect(res.isError).toBeFalsy();
  return (res.structuredContent as any).artifact_id as string;
}

const status = async () => (await (await fetch(`${base}/api/preview/index`)).json()) as any;
const search = async (q: string, params = "") =>
  (await (await fetch(`${base}/api/preview/search?q=${encodeURIComponent(q)}${params}`)).json()) as any;
const reindex = () => fetch(`${base}/api/preview/index/reindex`, { method: "POST" });

/** Poll until `check` holds (the indexer is asynchronous; no fixed sleeps). */
async function waitFor(check: () => boolean | Promise<boolean>, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Requests that embedded indexed text (not a search query). */
const indexRequests = () => fake.requests.filter((r) => r.body.input.some((t) => t.includes(" › ")));

describe("embedding in the background", () => {
  it("a push returns while the endpoint is parked; the text is sent as '<session title> › <artifact title>' once idle", async () => {
    const server = boot(fake.config("model-a"));
    const release = fake.hold();
    await pushMd("s-bg", "Pruning policy", "retention pruning of channel artifacts", { session_title: "Ops notes" });
    // The push has returned although the endpoint has not answered, and keyword rows
    // are written before the network call, so the artifact is findable while parked.
    await waitFor(async () => (await search("pruning")).hits.length === 1);
    await waitFor(() => fake.requests.length === 1);
    release();
    await server.indexer!.idle();
    const requests = indexRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.input.every((t) => t.startsWith("Ops notes › Pruning policy"))).toBe(true);
    expect(requests[0]!.body.model).toBe("model-a");
  });

  it("splits an artifact of more than 16 chunks into requests of at most 16 inputs", async () => {
    const server = boot(fake.config());
    const body = Array.from({ length: 40 }, (_, i) => `## Part ${i}\n\n${"filler words ".repeat(130)}`).join("\n\n");
    await pushMd("s-big", "Big", body);
    await server.indexer!.idle();
    const sizes = indexRequests().map((r) => r.body.input.length);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(16);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeGreaterThan(16);
    expect((await status()).embedded).toBe(1);
  });

  it("sends the bearer header only when a key is set", async () => {
    const server = boot({ ...fake.config(), apiKey: "k-123" });
    await pushMd("s-key", "Keyed", "billing invoice");
    await server.indexer!.idle();
    expect(indexRequests()[0]!.authorization).toBe("Bearer k-123");
  });
});

describe("hybrid search", () => {
  it("finds a paraphrase that shares no words, in hybrid mode with no reason", async () => {
    const server = boot(fake.config());
    await pushMd("s-h", "Pruning policy", "retention pruning of channel artifacts");
    await pushMd("s-h", "Invoices", "billing invoice run for march");
    await server.indexer!.idle();
    const res = await search("how long are items kept");
    expect(res.mode).toBe("hybrid");
    expect(res.reason).toBeUndefined();
    expect(res.hits[0].title).toBe("Pruning policy");
    expect(res.hits[0].snippet).toContain("retention");
  });

  it("sends the query as typed, and ranks an exact-string match first via the keyword list", async () => {
    const server = boot(fake.config());
    await pushMd("s-x", "Plain", "retention notes without any ticket");
    await pushMd("s-x", "Ticket", "see ticket TKT-4711 for the follow up");
    await pushMd("s-x", "Other", "billing invoice for april");
    await server.indexer!.idle();
    const res = await search("TKT-4711");
    expect(res.mode).toBe("hybrid");
    expect(res.hits[0].title).toBe("Ticket");
    expect(fake.requests.at(-1)!.body.input).toEqual(["TKT-4711"]);
  });

  it("answers through the MCP tool in hybrid mode", async () => {
    const server = boot(fake.config());
    await pushMd("s-m", "Pruning policy", "retention pruning of channel artifacts");
    await server.indexer!.idle();
    const res = await mcp("search_artifacts", { query: "how long are items kept" });
    const sc = res.structuredContent as any;
    expect(sc.mode).toBe("hybrid");
    expect(sc.reason).toBeUndefined();
    expect(sc.hits[0].title).toBe("Pruning policy");
    expect((res.content as any[])[0].text.split("\n")[0]).toContain("hybrid");
  });

  it("honours the session filter on the vector list", async () => {
    const server = boot(fake.config());
    await pushMd("s-f1", "In one", "retention pruning policy");
    await pushMd("s-f2", "In two", "retention pruning policy");
    await server.indexer!.idle();
    const res = await search("how long are items kept", "&session=s-f2");
    expect(res.hits.map((h: any) => h.title)).toEqual(["In two"]);
  });
});

describe("keyword fallback", () => {
  it("is reported as not configured when no embedding is configured, and no request is ever made", async () => {
    const server = boot(null);
    await pushMd("s-off", "Doc", "retention pruning");
    await server.indexer!.idle();
    const res = await search("retention");
    expect(res).toMatchObject({ mode: "keyword", reason: "embedding endpoint not configured" });
    expect(res.hits).toHaveLength(1);
    expect(await status()).toMatchObject({ embedded: 0, pending: 0, model: null, images: false });
    expect(fake.requests).toHaveLength(0);
  });

  it("does not key off OPENROUTER_API_KEY and reads nothing from the environment when injected config is null", async () => {
    process.env.OPENROUTER_API_KEY = "sk-never-used-for-embedding";
    process.env.AURORA_EMBEDDING_URL = fake.url;
    process.env.AURORA_EMBEDDING_MODEL = "env-model";
    const server = boot(null);
    await pushMd("s-env", "Doc", "retention pruning");
    await server.indexer!.idle();
    expect((await search("retention")).reason).toBe("embedding endpoint not configured");
    expect(fake.requests).toHaveLength(0);
  });

  it("reads AURORA_EMBEDDING_URL and AURORA_EMBEDDING_MODEL from the environment once, at server creation", async () => {
    process.env.AURORA_EMBEDDING_URL = `${fake.url}/`;
    process.env.AURORA_EMBEDDING_MODEL = "env-model";
    const artifactsDir = mkdtempSync(join(tmpdir(), "aurora-semantic-env-"));
    dirs.push(artifactsDir);
    const server = createServer(PORT, { artifactsDir });
    servers.push(server);
    scrubEnv();
    await pushMd("s-env2", "Doc", "retention pruning");
    await server.indexer!.idle();
    expect(await status()).toMatchObject({ model: "env-model", embedded: 1, pending: 0 });
    expect(indexRequests()[0]!.body.model).toBe("env-model");
  });

  it("falls back with the unreachable reason when the endpoint fails; the push still succeeds; the artifact is pending", async () => {
    const server = boot(fake.config());
    await pushMd("s-fail", "First", "retention pruning policy");
    await server.indexer!.idle();
    fake.fail(503);
    await pushMd("s-fail", "Second", "billing invoice summary");
    await server.indexer!.idle();

    expect(await status()).toMatchObject({ total: 2, indexed: 2, embedded: 1, pending: 1, model: "fake-embed" });
    const keyword = await search("invoice");
    expect(keyword.hits.map((h: any) => h.title)).toEqual(["Second"]);
    const res = await search("how long are items kept");
    expect(res).toMatchObject({ mode: "keyword", reason: "embedding endpoint unreachable" });
    // nothing retries by itself: one failed index request for Second, none since
    expect(indexRequests()).toHaveLength(2);
    await server.indexer!.idle();
    expect(indexRequests()).toHaveLength(2);
  });

  it("Reindex then embeds only the artifact whose embed failed", async () => {
    const server = boot(fake.config());
    await pushMd("s-re", "First", "retention pruning policy");
    await server.indexer!.idle();
    fake.fail(503);
    await pushMd("s-re", "Second", "billing invoice summary");
    await server.indexer!.idle();
    fake.reset();

    expect((await reindex()).status).toBe(202);
    await server.indexer!.idle();
    expect(await status()).toMatchObject({ state: "idle", embedded: 2, pending: 0, last_error: null });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.body.input.every((t) => t.startsWith("s-re › Second"))).toBe(true);
    expect((await search("invoice")).mode).toBe("hybrid");
  });

  it("falls back within about 3 seconds when the query embed is slower than that", async () => {
    const server = boot(fake.config());
    await pushMd("s-slow", "Doc", "retention pruning policy");
    await server.indexer!.idle();
    fake.delay(5000);
    const started = Date.now();
    const res = await search("retention");
    const took = Date.now() - started;
    expect(res).toMatchObject({ mode: "keyword", reason: "embedding endpoint unreachable" });
    expect(res.hits).toHaveLength(1);
    expect(took).toBeGreaterThanOrEqual(2800);
    expect(took).toBeLessThan(4500);
  });

  it("reports 'run Reindex' when the index holds no vectors for the configured model, without calling the endpoint", async () => {
    const server = boot(null);
    await pushMd("s-nov", "Doc", "retention pruning policy");
    await server.indexer!.idle();
    shutdown(server);

    const second = boot(fake.config("model-a"), dirs[0]);
    await second.indexer!.idle();
    fake.reset();
    const res = await search("retention");
    expect(res).toMatchObject({
      mode: "keyword",
      reason: "no embeddings for the configured model yet; run Reindex",
    });
    expect(res.hits).toHaveLength(1);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("changing the model", () => {
  it("shows embedded 0 after a restart with another model, then Reindex re-embeds everything and old vectors never matter", async () => {
    const first = boot(fake.config("model-a"));
    await pushMd("s-model", "One", "retention pruning policy");
    await pushMd("s-model", "Two", "billing invoice summary");
    await first.indexer!.idle();
    expect(await status()).toMatchObject({ model: "model-a", embedded: 2, pending: 0 });
    shutdown(first);

    const second = boot(fake.config("model-b"), dirs[0]);
    expect(await status()).toMatchObject({ model: "model-b", total: 2, indexed: 2, embedded: 0, pending: 2 });
    expect(await search("how long are items kept")).toMatchObject({
      mode: "keyword",
      reason: "no embeddings for the configured model yet; run Reindex",
    });

    fake.reset();
    await reindex();
    await second.indexer!.idle();
    expect(await status()).toMatchObject({ model: "model-b", embedded: 2, pending: 0 });
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.every((r) => r.body.model === "model-b")).toBe(true);
    const res = await search("how long are items kept");
    expect(res.mode).toBe("hybrid");
    expect(res.hits[0].title).toBe("One");
  });
});

describe("replacing an artifact", () => {
  it("re-embeds the new content and drops the old vectors", async () => {
    const server = boot(fake.config());
    const id = await pushMd("s-rep", "Doc", "retention pruning policy");
    await server.indexer!.idle();
    await pushMd("s-rep", "Doc", "billing invoice summary", { artifact_id: id });
    await server.indexer!.idle();
    expect(await status()).toMatchObject({ total: 1, embedded: 1, pending: 0 });
    expect(indexRequests()).toHaveLength(2);
    const res = await search("invoice");
    expect(res.hits.map((h: any) => h.artifact_id)).toEqual([id]);
  });
});

describe("delete responses do not wait on embedding calls", () => {
  const within = <T,>(p: Promise<T>, ms: number) =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`still waiting after ${ms} ms`)), ms))]);

  it("answers an artifact delete promptly while another artifact's embed is parked at the endpoint", async () => {
    const server = boot(fake.config());
    const doomed = await pushMd("s-del", "Doomed", "retention pruning policy");
    await server.indexer!.idle();
    const release = fake.hold();
    await pushMd("s-del", "Busy", "billing invoice summary"); // its embed now parks the indexer queue
    try {
      const res = await within(fetch(`${base}/api/preview/sessions/s-del/artifacts/${doomed}`, { method: "DELETE" }), 2000);
      expect(res.status).toBe(200);
      // the Search index no longer holds the deleted artifact, even though the queue is still blocked
      expect(server.searchIndex!.entries().map((e) => e.artifact_id)).not.toContain(doomed);
      expect((await search("retention")).hits).toEqual([]);
    } finally {
      release();
    }
    await server.indexer!.idle();
    expect((await status()).embedded).toBe(1);
  });

  it("an artifact deleted while its own embed is in flight never gains vectors or index entries", async () => {
    const server = boot(fake.config());
    const release = fake.hold();
    const id = await pushMd("s-del2", "Doomed", "retention pruning policy");
    try {
      const res = await within(fetch(`${base}/api/preview/sessions/s-del2/artifacts/${id}`, { method: "DELETE" }), 2000);
      expect(res.status).toBe(200);
    } finally {
      release();
    }
    await server.indexer!.idle();
    expect(server.searchIndex!.entries()).toEqual([]);
    expect(server.searchIndex!.hasVectors("fake-embed")).toBe(false);
    expect((await search("retention")).hits).toEqual([]);
  });
});
