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
 * `fake.requests` holds the parsed body and headers of each request;
 * `fake.fail(503)` / `fake.fail(null)`, `fake.delay(5000)`, `fake.hold()`
 * (returns a release function) and `fake.reset()` change behaviour mid-test.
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

export const DEFAULT_FAKE_TOPICS: string[][] = [
  ["retention", "how long are items kept", "pruned after"],
  ["billing", "invoice"],
  ["deploy", "release"],
];

export interface FakeEmbeddingEndpoint {
  /** Base URL including the version path; the client appends `/embeddings`. */
  readonly url: string;
  /** Every request received, in arrival order. */
  readonly requests: RecordedRequest[];
  /** An `EmbeddingConfig` pointing at this endpoint. */
  config(model?: string, extra?: { apiKey?: string; images?: boolean }): { url: string; model: string; apiKey?: string; images: boolean };
  /** Answer every request with this HTTP status until `fail(null)`; `null` restores success. */
  fail(status: number | null): void;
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
  let failStatus: number | null = null;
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
      const body = (await req.json()) as RecordedRequest["body"];
      requests.push({ path, authorization: req.headers.get("authorization"), body });
      if (gate) await gate;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (failStatus !== null) return new Response("fake endpoint failure", { status: failStatus });
      // Reverse order on the wire: a client must order results by `index`.
      const data = body.input.map((text, index) => ({ index, embedding: vectorFor(text) })).reverse();
      return Response.json({ object: "list", model: body.model, data });
    },
  });

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    config: (model = "fake-embed", extra = {}) => ({
      url: `http://127.0.0.1:${port}/v1`,
      model,
      images: false,
      ...extra,
    }),
    fail: (status) => {
      failStatus = status;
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
      failStatus = null;
      delayMs = 0;
      gate = null;
    },
    vectorFor,
    stop: () => server.stop(true),
  };
}
