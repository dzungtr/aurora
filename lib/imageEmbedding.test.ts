import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server";
import { IMAGE_READ_CAP_BYTES } from "./artifactReads";
import type { EmbeddingConfig } from "./embeddingClient";
import { startFakeEmbeddingEndpoint } from "./fakeEmbeddingEndpoint";

// Fixed loopback ports from the sandbox-allowed range (5000-5999).
const FAKE_PORT = 5334;
const PORT = 5335;
const base = `http://127.0.0.1:${PORT}`;

// Hermetic: every embedding endpoint here is the fake; never a real provider.
function scrubEnv() {
  for (const key of Object.keys(process.env)) if (key.startsWith("AURORA_EMBEDDING_")) delete process.env[key];
  delete process.env.OPENROUTER_API_KEY;
}
scrubEnv();

// The fake embeds an image as its bytes read as text, so these bytes sit on the "diagram" topic.
const fake = startFakeEmbeddingEndpoint(FAKE_PORT, {
  topics: [
    ["architecture diagram", "three boxes"],
    ["billing", "invoice"],
  ],
});
afterAll(() => fake.stop());

type Server = ReturnType<typeof createServer>;
const dirs: string[] = [];
const servers: Server[] = [];

function boot(embedding: EmbeddingConfig | null, dir?: string): Server {
  const artifactsDir = dir ?? mkdtempSync(join(tmpdir(), "aurora-image-embed-"));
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
  const client = new Client({ name: "image-embed-test", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  return res;
}

/** A PNG-looking blob (signature, then `marker` text), padded to `size` bytes when given. */
function png(marker: string, size = 0): Uint8Array {
  const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(marker)]);
  return size > head.length ? Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)]) : head;
}

async function pushImage(session_id: string, title: string, bytes: Uint8Array, extra: Record<string, unknown> = {}) {
  const res = await mcp("push_image", {
    session_id,
    title,
    source: { base64: Buffer.from(bytes).toString("base64"), mime: "image/png" },
    ...extra,
  });
  expect(res.isError).toBeFalsy();
  return (res.structuredContent as any).artifact_id as string;
}

async function pushMd(session_id: string, title: string, content: string) {
  const res = await mcp("push_markdown", { session_id, title, content });
  expect(res.isError).toBeFalsy();
  return (res.structuredContent as any).artifact_id as string;
}

const status = async () => (await (await fetch(`${base}/api/preview/index`)).json()) as any;
const search = async (q: string, params = "") =>
  (await (await fetch(`${base}/api/preview/search?q=${encodeURIComponent(q)}${params}`)).json()) as any;
const reindex = () => fetch(`${base}/api/preview/index/reindex`, { method: "POST" });

const withImages = (model = "fake-embed"): EmbeddingConfig => fake.config(model, { images: true });

describe("image embedding on push", () => {
  it("sends exactly one image request, one data-URL image object, and never mixes strings with it", async () => {
    const server = boot(withImages());
    await pushImage("s-img", "IMG_0042", png("three boxes joined by arrows"));
    await server.indexer!.idle();

    expect(fake.imageRequests).toHaveLength(1);
    const req = fake.imageRequests[0]!;
    expect(req.body.input).toHaveLength(1);
    expect(req.body.input[0]!.content).toHaveLength(1);
    expect(req.body.input[0]!.content[0]!.type).toBe("image_url");
    expect(req.body.input[0]!.content[0]!.image_url.url.startsWith("data:image/png;base64,")).toBe(true);
    expect(req.body.model).toBe("fake-embed");
    expect(req.body.encoding_format).toBe("float");
    expect(Buffer.from(req.bytes).toString("latin1")).toContain("three boxes joined by arrows");
    // the title still goes out as a separate, text-only request
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.every((r) => r.body.input.every((t) => typeof t === "string"))).toBe(true);
    expect(fake.malformedRequests).toHaveLength(0);
    expect(await status()).toMatchObject({ total: 1, indexed: 1, embedded: 1, pending: 0, images: true, model: "fake-embed" });
  });

  it("a text query that shares no word with the title finds the image: type image, snippet equal to the title, hybrid", async () => {
    const server = boot(withImages());
    await pushImage("s-q", "IMG_0042", png("three boxes joined by arrows"));
    await pushMd("s-q", "Invoices", "billing invoice run for march");
    await server.indexer!.idle();

    const res = await search("architecture diagram");
    expect(res.mode).toBe("hybrid");
    expect(res.reason).toBeUndefined();
    expect(res.hits[0]).toMatchObject({ type: "image", title: "IMG_0042", snippet: "IMG_0042" });
    expect(res.hits.filter((h: any) => h.artifact_id === res.hits[0].artifact_id)).toHaveLength(1);

    const only = await search("architecture diagram", "&type=image");
    expect(only.hits.map((h: any) => h.title)).toEqual(["IMG_0042"]);
    const viaMcp = (await mcp("search_artifacts", { query: "architecture diagram" })).structuredContent as any;
    expect(viaMcp.hits[0]).toMatchObject({ type: "image", snippet: "IMG_0042" });
  });

  it("replacing an image in place embeds the new bytes", async () => {
    const server = boot(withImages());
    const id = await pushImage("s-rep", "IMG_0042", png("three boxes"));
    await server.indexer!.idle();
    await pushImage("s-rep", "IMG_0042", png("billing invoice scan"), { artifact_id: id });
    await server.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(2);
    expect(await status()).toMatchObject({ total: 1, embedded: 1, pending: 0 });
    expect((await search("invoice", "&type=image")).hits.map((h: any) => h.artifact_id)).toEqual([id]);
  });
});

describe("images that are title-only", () => {
  it("an image over 4 MiB sends no image request, is findable by title, and is not pending", async () => {
    const server = boot(withImages());
    await pushImage("s-big", "Huge scan", png("three boxes", IMAGE_READ_CAP_BYTES + 1));
    await server.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(0);
    expect(fake.malformedRequests).toHaveLength(0);
    expect((await search("Huge")).hits.map((h: any) => h.title)).toEqual(["Huge scan"]);
    expect(await status()).toMatchObject({ total: 1, indexed: 1, embedded: 1, pending: 0, images: true });
    // Reindex does not try either
    await reindex();
    await server.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(0);
    expect(await status()).toMatchObject({ pending: 0 });
  });

  it("an image of exactly 4 MiB is embedded", async () => {
    const server = boot(withImages());
    await pushImage("s-edge", "Edge", png("three boxes", IMAGE_READ_CAP_BYTES));
    await server.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(1);
  });

  it("with the flag off no image request is ever sent, images are findable by title, and status images is false", async () => {
    const server = boot(fake.config());
    await pushImage("s-off", "IMG_0042", png("three boxes"));
    await server.indexer!.idle();
    await reindex();
    await server.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(0);
    expect(fake.malformedRequests).toHaveLength(0);
    expect((await search("IMG_0042")).hits[0]).toMatchObject({ type: "image", snippet: "IMG_0042" });
    expect(await status()).toMatchObject({ images: false, embedded: 1, pending: 0 });
  });

  it("turning the flag off after images were embedded sends no image request and leaves nothing pending", async () => {
    const first = boot(withImages());
    await pushImage("s-flip", "IMG_0042", png("three boxes"));
    await first.indexer!.idle();
    shutdown(first);
    fake.reset();

    const second = boot(fake.config(), dirs[0]);
    await reindex();
    await second.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(0);
    expect(await status()).toMatchObject({ images: false, embedded: 1, pending: 0 });
  });
});

describe("image embed failures", () => {
  it("a 404 never fails the push, leaves the title searchable and the image pending; Reindex clears it", async () => {
    const server = boot(withImages());
    fake.failImages(404);
    await pushImage("s-fail", "IMG_0042", png("three boxes"));
    await server.indexer!.idle();

    expect(server.indexer!.failures).toBe(1);
    expect(fake.imageRequests).toHaveLength(1);
    expect((await search("IMG_0042")).hits.map((h: any) => h.title)).toEqual(["IMG_0042"]);
    expect(await status()).toMatchObject({ total: 1, indexed: 1, embedded: 0, pending: 1, images: true });
    expect((await status()).last_error).toContain("404");
    // no automatic retry
    await server.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(1);

    fake.reset();
    await reindex();
    await server.indexer!.idle();
    expect(await status()).toMatchObject({ embedded: 1, pending: 0, last_error: null });
    // the title's text vector was already stored: only the image is requested
    expect(fake.requests).toHaveLength(0);
    expect(fake.imageRequests).toHaveLength(1);
  });
});

describe("Reindex and image vectors", () => {
  it("over a store with embedded text but no image vectors, sends only image requests", async () => {
    const first = boot(fake.config());
    await pushImage("s-re", "IMG_0042", png("three boxes"));
    await pushMd("s-re", "Invoices", "billing invoice run for march");
    await first.indexer!.idle();
    shutdown(first);

    const second = boot(withImages(), dirs[0]);
    expect(await status()).toMatchObject({ total: 2, embedded: 1, pending: 1, images: true });
    fake.reset();
    await reindex();
    await second.indexer!.idle();
    expect(fake.requests).toHaveLength(0);
    expect(fake.imageRequests).toHaveLength(1);
    expect(await status()).toMatchObject({ embedded: 2, pending: 0 });
    expect((await search("architecture diagram")).hits[0]).toMatchObject({ type: "image" });

    // a second click costs nothing
    fake.reset();
    await reindex();
    await second.indexer!.idle();
    expect(fake.requests).toHaveLength(0);
    expect(fake.imageRequests).toHaveLength(0);
  });

  it("re-embeds an image whose vector was made by another model", async () => {
    const first = boot(withImages("model-a"));
    await pushImage("s-model", "IMG_0042", png("three boxes"));
    await first.indexer!.idle();
    shutdown(first);

    const second = boot(withImages("model-b"), dirs[0]);
    expect(await status()).toMatchObject({ model: "model-b", embedded: 0, pending: 1 });
    fake.reset();
    await reindex();
    await second.indexer!.idle();
    expect(fake.imageRequests).toHaveLength(1);
    expect(fake.imageRequests[0]!.body.model).toBe("model-b");
    expect(await status()).toMatchObject({ embedded: 1, pending: 0 });
  });
});
