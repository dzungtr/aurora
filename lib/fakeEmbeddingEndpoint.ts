/**
 * Fake embedding endpoint for tests (spec #118, Testing Decisions; handoff H5).
 * A local `Bun.serve` standing in for an OpenAI-compatible provider: it answers
 * `POST <url>/embeddings` with deterministic vectors, records every request,
 * and can be switched to fail, to delay, or to hold requests until released.
 * No test ever calls a real endpoint.
 *
 * Vectors are derived from the input: each topic is a list of phrasings, and a
 * vector has one component per topic counting how often any of its phrasings
 * occurs (case-insensitive), plus one tiny constant component so no vector is
 * all zeros. Listing two phrasings under one topic makes texts that share no
 * words neighbours:
 *
 *   const fake = startFakeEmbeddingEndpoint(5330, {
 *     topics: [["retention", "how long are items kept"], ["billing", "invoice"]],
 *   });
 *   // inject the config; the server then never reads AURORA_EMBEDDING_* itself
 *   createServer(port, { artifactsDir, embedding: fake.config("test-model") });
 *
 * `fake.requests` holds the parsed body and headers of each text request;
 * `fake.fail(503)` / `fake.fail(null)`, `fake.delay(5000)`, `fake.hold()`
 * (returns a release function) and `fake.reset()` change behaviour mid-test.
 *
 * Image inputs: a request whose `input` is exactly one
 * `{ content: [{ type: "image_url", image_url: { url: "data:<mime>;base64,…" } }] }`
 * object is an image request, recorded in `fake.imageRequests` (not in
 * `fake.requests`). Its vector is `vectorFor` of the decoded image bytes read
 * as latin1 text, so a test image whose bytes spell a topic phrasing lands on
 * that topic and a text query on that topic finds it. `fake.failImages(404)`
 * fails image requests only. Like OpenRouter, the fake answers HTTP 400 to any
 * other mix of strings and objects and records it in `fake.malformedRequests`.
 */

export interface FakeEmbeddingOptions {
  /** One entry per vector component; each entry lists phrasings counted as that topic. */
  topics?: string[][];
}

export interface RecordedRequest {
  path: string;
  authorization: string | null;
  body: { model: string; input: string[]; encoding_format: string };
}

export interface RecordedImageRequest {
  path: string;
  authorization: string | null;
  body: {
    model: string;
    input: { content: { type: string; image_url: { url: string } }[] }[];
    encoding_format: string;
  };
  /** The data URL's mime type and decoded bytes. */
  mime: string;
  bytes: Uint8Array;
}

export const DEFAULT_FAKE_TOPICS: string[][] = [
  ["retention", "how long are items kept", "pruned after"],
  ["billing", "invoice"],
  ["deploy", "release"],
];

export interface FakeEmbeddingEndpoint {
  /** Base URL including the version path; the client appends `/embeddings`. */
  readonly url: string;
  /** Every text request received, in arrival order. */
  readonly requests: RecordedRequest[];
  /** Every image request received, in arrival order. */
  readonly imageRequests: RecordedImageRequest[];
  /** Requests that were neither all strings nor exactly one image object (answered 400). */
  readonly malformedRequests: unknown[];
  /** An `EmbeddingConfig` pointing at this endpoint. */
  config(model?: string, extra?: { apiKey?: string; images?: boolean }): { url: string; model: string; apiKey?: string; images: boolean };
  /** Answer every request with this HTTP status until `fail(null)`; `null` restores success. */
  fail(status: number | null): void;
  /** Answer image requests only with this HTTP status until `failImages(null)`. */
  failImages(status: number | null): void;
  /** Wait this long before answering every request; 0 restores. */
  delay(ms: number): void;
  /** Park every request until the returned function is called. */
  hold(): () => void;
  /** Forget recorded requests and restore normal behaviour. */
  reset(): void;
  /** The vector the fake produces for `text`, unit-normalised. */
  vectorFor(text: string): number[];
  stop(): void;
}

export function startFakeEmbeddingEndpoint(port: number, options: FakeEmbeddingOptions = {}): FakeEmbeddingEndpoint {
  const topics = (options.topics ?? DEFAULT_FAKE_TOPICS).map((t) => t.map((p) => p.toLowerCase()));
  const requests: RecordedRequest[] = [];
  const imageRequests: RecordedImageRequest[] = [];
  const malformedRequests: unknown[] = [];
  let failStatus: number | null = null;
  let failImageStatus: number | null = null;
  let delayMs = 0;
  let gate: Promise<void> | null = null;

  const vectorFor = (text: string): number[] => {
    const lower = text.toLowerCase();
    const raw = topics.map((phrasings) =>
      phrasings.reduce((n, p) => n + (lower.split(p).length - 1), 0)
    );
    raw.push(0.01);
    const norm = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    return raw.map((x) => x / norm);
  };

  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST" || !path.endsWith("/embeddings")) return new Response("not found", { status: 404 });
      const body = (await req.json()) as { model: string; input: unknown[]; encoding_format: string };
      const authorization = req.headers.get("authorization");
      const image = imageOf(body.input);
      if (image) {
        imageRequests.push({ path, authorization, body: body as RecordedImageRequest["body"], ...image });
      } else if (body.input.every((x) => typeof x === "string")) {
        requests.push({ path, authorization, body: body as RecordedRequest["body"] });
      } else {
        malformedRequests.push(body);
        return new Response("mixed or unsupported input", { status: 400 });
      }
      if (gate) await gate;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (failStatus !== null) return new Response("fake endpoint failure", { status: failStatus });
      if (image) {
        if (failImageStatus !== null) return new Response("fake endpoint image failure", { status: failImageStatus });
        const embedding = vectorFor(Buffer.from(image.bytes).toString("latin1"));
        return Response.json({ object: "list", model: body.model, data: [{ index: 0, embedding }] });
      }
      // Reverse order on the wire: a client must order results by `index`.
      const data = (body.input as string[]).map((text, index) => ({ index, embedding: vectorFor(text) })).reverse();
      return Response.json({ object: "list", model: body.model, data });
    },
  });

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    imageRequests,
    malformedRequests,
    config: (model = "fake-embed", extra = {}) => ({
      url: `http://127.0.0.1:${port}/v1`,
      model,
      images: false,
      ...extra,
    }),
    fail: (status) => {
      failStatus = status;
    },
    failImages: (status) => {
      failImageStatus = status;
    },
    delay: (ms) => {
      delayMs = ms;
    },
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
    reset: () => {
      requests.length = 0;
      imageRequests.length = 0;
      malformedRequests.length = 0;
      failStatus = null;
      failImageStatus = null;
      delayMs = 0;
      gate = null;
    },
    vectorFor,
    stop: () => server.stop(true),
  };
}

/** The data-URL payload when `input` is exactly one image object and nothing else. */
function imageOf(input: unknown[]): { mime: string; bytes: Uint8Array } | null {
  if (input.length !== 1) return null;
  const item = input[0] as { content?: { type?: string; image_url?: { url?: string } }[] } | string;
  if (typeof item === "string" || !Array.isArray(item?.content) || item.content.length !== 1) return null;
  const part = item.content[0]!;
  const match = part.type === "image_url" ? /^data:([^;,]+);base64,(.*)$/s.exec(part.image_url?.url ?? "") : null;
  return match ? { mime: match[1]!, bytes: new Uint8Array(Buffer.from(match[2]!, "base64")) } : null;
}
