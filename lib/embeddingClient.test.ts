import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { EmbeddingClient, EmbeddingError, loadEmbeddingConfig } from "./embeddingClient";
import { startFakeEmbeddingEndpoint } from "./fakeEmbeddingEndpoint";

// Fixed loopback ports from the sandbox-allowed range (5000-5999).
const PORT = 5330;
const MALFORMED_PORT = 5331;
const UNUSED_PORT = 5339;
const fake = startFakeEmbeddingEndpoint(PORT, { topics: [["alpha"], ["beta"]] });
afterAll(() => fake.stop());
beforeEach(() => fake.reset());

const norm = (v: Float32Array) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
const f32 = (xs: number[]) => xs.map((x) => Math.fround(x));

describe("loadEmbeddingConfig", () => {
  it("is null unless both URL and MODEL are set", () => {
    expect(loadEmbeddingConfig({})).toBeNull();
    expect(loadEmbeddingConfig({ AURORA_EMBEDDING_URL: "http://x/v1" })).toBeNull();
    expect(loadEmbeddingConfig({ AURORA_EMBEDDING_MODEL: "m" })).toBeNull();
    expect(loadEmbeddingConfig({ AURORA_EMBEDDING_URL: "", AURORA_EMBEDDING_MODEL: "m" })).toBeNull();
  });

  it("reads url (trailing slashes trimmed), model, optional key, and images only when exactly \"true\"", () => {
    expect(loadEmbeddingConfig({ AURORA_EMBEDDING_URL: "http://x/v1//", AURORA_EMBEDDING_MODEL: "m" })).toEqual({
      url: "http://x/v1",
      model: "m",
      images: false,
    });
    expect(
      loadEmbeddingConfig({
        AURORA_EMBEDDING_URL: "http://x/v1",
        AURORA_EMBEDDING_MODEL: "m",
        AURORA_EMBEDDING_API_KEY: "k",
        AURORA_EMBEDDING_IMAGES: "true",
      })
    ).toEqual({ url: "http://x/v1", model: "m", apiKey: "k", images: true });
    expect(
      loadEmbeddingConfig({ AURORA_EMBEDDING_URL: "u", AURORA_EMBEDDING_MODEL: "m", AURORA_EMBEDDING_IMAGES: "yes" })!.images
    ).toBe(false);
  });

  it("does not key off OPENROUTER_API_KEY", () => {
    expect(loadEmbeddingConfig({ OPENROUTER_API_KEY: "sk-x" })).toBeNull();
  });
});

describe("EmbeddingClient.embedTexts", () => {
  it("exposes model and images from the config", () => {
    const client = new EmbeddingClient({ ...fake.config("m-1"), images: true });
    expect(client.model).toBe("m-1");
    expect(client.images).toBe(true);
  });

  it("posts {model, input, encoding_format: float} to <url>/embeddings and returns unit vectors in input order", async () => {
    const client = new EmbeddingClient(fake.config("m-1"));
    const vectors = await client.embedTexts(["alpha alpha", "beta", "alpha beta beta"], { timeoutMs: 2000 });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.path).toBe("/v1/embeddings");
    expect(fake.requests[0]!.body).toEqual({
      model: "m-1",
      input: ["alpha alpha", "beta", "alpha beta beta"],
      encoding_format: "float",
    });
    expect(vectors).toHaveLength(3);
    for (const v of vectors) {
      expect(v).toBeInstanceOf(Float32Array);
      expect(norm(v)).toBeCloseTo(1, 5);
    }
    // the fake answers in reverse wire order; the client must restore input order
    expect(Array.from(vectors[0]!)).toEqual(f32(fake.vectorFor("alpha alpha")));
    expect(Array.from(vectors[1]!)).toEqual(f32(fake.vectorFor("beta")));
  });

  it("normalises vectors the endpoint returns unnormalised", async () => {
    const raw = Bun.serve({
      port: MALFORMED_PORT,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ data: [{ index: 0, embedding: [3, 4] }] }),
    });
    try {
      const [v] = await new EmbeddingClient({ url: `http://127.0.0.1:${MALFORMED_PORT}`, model: "m", images: false }).embedTexts(["x"], {
        timeoutMs: 1000,
      });
      expect(Array.from(v!)).toEqual(f32([0.6, 0.8]));
    } finally {
      raw.stop(true);
    }
  });

  it("sends the bearer header only when a key is set", async () => {
    await new EmbeddingClient(fake.config("m")).embedTexts(["a"], { timeoutMs: 2000 });
    await new EmbeddingClient(fake.config("m", { apiKey: "secret" })).embedTexts(["a"], { timeoutMs: 2000 });
    expect(fake.requests[0]!.authorization).toBeNull();
    expect(fake.requests[1]!.authorization).toBe("Bearer secret");
  });

  it("sends at most 16 inputs per request and keeps order across batches", async () => {
    const inputs = Array.from({ length: 37 }, (_, i) => (i % 2 === 0 ? `alpha ${i}` : `beta ${i}`));
    const vectors = await new EmbeddingClient(fake.config()).embedTexts(inputs, { timeoutMs: 2000 });
    expect(fake.requests.map((r) => r.body.input.length)).toEqual([16, 16, 5]);
    expect(vectors).toHaveLength(37);
    expect(Array.from(vectors[36]!)).toEqual(f32(fake.vectorFor(inputs[36]!)));
  });

  it("rejects with EmbeddingError carrying the status on a non-2xx response", async () => {
    fake.fail(503);
    const err = await new EmbeddingClient(fake.config()).embedTexts(["a"], { timeoutMs: 2000 }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err.status).toBe(503);
    expect(err.message.length).toBeGreaterThan(0);
  });

  it("rejects with EmbeddingError on a timeout", async () => {
    fake.delay(2000);
    const started = Date.now();
    const err = await new EmbeddingClient(fake.config()).embedTexts(["a"], { timeoutMs: 100 }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("rejects with EmbeddingError when the endpoint is unreachable", async () => {
    const err = await new EmbeddingClient({ url: `http://127.0.0.1:${UNUSED_PORT}/v1`, model: "m", images: false })
      .embedTexts(["a"], { timeoutMs: 1000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
  });

  it("rejects with EmbeddingError on a malformed body", async () => {
    const bad = Bun.serve({
      port: MALFORMED_PORT,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/short/embeddings") return Response.json({ data: [] });
        if (path === "/nan/embeddings") return Response.json({ data: [{ index: 0, embedding: ["x"] }] });
        if (path === "/html/embeddings") return new Response("<html>", { status: 200 });
        return Response.json({ nope: true });
      },
    });
    try {
      for (const base of ["short", "nan", "html", "other"]) {
        const err = await new EmbeddingClient({ url: `http://127.0.0.1:${MALFORMED_PORT}/${base}`, model: "m", images: false })
          .embedTexts(["a"], { timeoutMs: 1000 })
          .catch((e) => e);
        expect(err).toBeInstanceOf(EmbeddingError);
      }
    } finally {
      bad.stop(true);
    }
  });
});

describe("EmbeddingClient.embedImage", () => {
  // Bytes that spell a topic: the fake embeds an image as its decoded bytes read as text.
  const bytes = new TextEncoder().encode("alpha alpha beta");
  const imageClient = (extra: { apiKey?: string } = {}) => new EmbeddingClient({ ...fake.config("m-img", extra), images: true });

  it("posts one image object as a base64 data URL, alone in the input, and returns a unit vector", async () => {
    const vector = await imageClient().embedImage(bytes, "image/png", { timeoutMs: 2000 });
    expect(fake.requests).toHaveLength(0);
    expect(fake.malformedRequests).toHaveLength(0);
    expect(fake.imageRequests).toHaveLength(1);
    const req = fake.imageRequests[0]!;
    expect(req.path).toBe("/v1/embeddings");
    expect(req.body).toEqual({
      model: "m-img",
      input: [
        {
          content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}` } }],
        },
      ],
      encoding_format: "float",
    });
    expect(vector).toBeInstanceOf(Float32Array);
    expect(norm(vector)).toBeCloseTo(1, 5);
    expect(Array.from(vector)).toEqual(f32(fake.vectorFor("alpha alpha beta")));
  });

  it("sends the bearer header only when a key is set", async () => {
    await imageClient().embedImage(bytes, "image/png", { timeoutMs: 2000 });
    await imageClient({ apiKey: "secret" }).embedImage(bytes, "image/jpeg", { timeoutMs: 2000 });
    expect(fake.imageRequests[0]!.authorization).toBeNull();
    expect(fake.imageRequests[1]!.authorization).toBe("Bearer secret");
    expect(fake.imageRequests[1]!.mime).toBe("image/jpeg");
  });

  it("rejects with EmbeddingError carrying the status on a non-2xx response (a text-only model answers 404)", async () => {
    fake.failImages(404);
    const err = await imageClient().embedImage(bytes, "image/png", { timeoutMs: 2000 }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err.status).toBe(404);
  });

  it("rejects with EmbeddingError on a timeout", async () => {
    fake.delay(2000);
    const started = Date.now();
    const err = await imageClient().embedImage(bytes, "image/png", { timeoutMs: 100 }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("rejects with EmbeddingError unless exactly one vector comes back", async () => {
    const bad = Bun.serve({
      port: MALFORMED_PORT,
      hostname: "127.0.0.1",
      fetch: (req) =>
        new URL(req.url).pathname === "/two/embeddings"
          ? Response.json({ data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [0, 1] }] })
          : Response.json({ data: [{ index: 0, embedding: ["x"] }] }),
    });
    try {
      for (const base of ["two", "nan"]) {
        const err = await new EmbeddingClient({ url: `http://127.0.0.1:${MALFORMED_PORT}/${base}`, model: "m", images: true })
          .embedImage(bytes, "image/png", { timeoutMs: 1000 })
          .catch((e) => e);
        expect(err).toBeInstanceOf(EmbeddingError);
      }
    } finally {
      bad.stop(true);
    }
  });
});
