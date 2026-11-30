/**
 * Embedding client (spec #118, D1/D2, ADR-0013): one OpenAI-compatible
 * `POST <base>/embeddings` client covering OpenRouter and Ollama, for text and
 * (opt-in, D9) single images. Vector length is never configured — it is
 * whatever arrives.
 */

export interface EmbeddingConfig {
  /** Base URL including the version path; `/embeddings` is appended. Trailing slashes trimmed. */
  url: string;
  model: string;
  apiKey?: string;
  /** Image embedding opt-in (`AURORA_EMBEDDING_IMAGES=true`); the model must be multimodal. */
  images: boolean;
}

/** Timeout for the query embed at search time. */
export const QUERY_TIMEOUT_MS = 3_000;
/** Timeout for embeds made while indexing. */
export const INDEX_TIMEOUT_MS = 60_000;
/** Text inputs per request. */
export const MAX_BATCH = 16;

export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Read embedding settings from the environment (once, at server creation).
 * Null — embedding off — unless both URL and MODEL are set. Never reads
 * `OPENROUTER_API_KEY`: that would silently send artifact text to OpenRouter.
 */
export function loadEmbeddingConfig(env: Record<string, string | undefined>): EmbeddingConfig | null {
  const url = env.AURORA_EMBEDDING_URL?.trim().replace(/\/+$/, "");
  const model = env.AURORA_EMBEDDING_MODEL?.trim();
  if (!url || !model) return null;
  const apiKey = env.AURORA_EMBEDDING_API_KEY?.trim();
  return {
    url,
    model,
    ...(apiKey ? { apiKey } : {}),
    images: env.AURORA_EMBEDDING_IMAGES === "true",
  };
}

export class EmbeddingClient {
  readonly model: string;
  readonly images: boolean;

  constructor(private readonly config: EmbeddingConfig) {
    this.model = config.model;
    this.images = config.images;
  }

  /**
   * Embed `texts` (non-empty), at most 16 per request. Returns unit-normalised
   * vectors in input order; `timeoutMs` bounds each request. Rejects with
   * `EmbeddingError` on any non-2xx status, timeout, or malformed body.
   */
  async embedTexts(texts: string[], { timeoutMs }: { timeoutMs: number }): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += MAX_BATCH) {
      out.push(...(await this.request(texts.slice(i, i + MAX_BATCH), timeoutMs)));
    }
    return out;
  }

  /**
   * Embed one image from its bytes, sent inline as a base64 data URL (aurora
   * binds to localhost, so a hosted provider could not fetch an aurora URL).
   * Precondition: `images` is true. The image is the only input of its
   * request — mixing it with strings is rejected by providers. Returns a
   * unit-normalised vector; rejects with `EmbeddingError` like `embedTexts`.
   */
  async embedImage(bytes: Uint8Array, mime: string, { timeoutMs }: { timeoutMs: number }): Promise<Float32Array> {
    const url = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
    const [vector] = await this.request([{ content: [{ type: "image_url", image_url: { url } }] }], timeoutMs);
    return vector!;
  }

  private async request(input: unknown[], timeoutMs: number): Promise<Float32Array[]> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    try {
      const res = await fetch(`${this.config.url}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.config.model, input, encoding_format: "float" }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new EmbeddingError(`embedding endpoint answered ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
      }
      return parseVectors(await res.json(), input.length);
    } catch (err) {
      if (err instanceof EmbeddingError) throw err;
      const name = (err as { name?: string })?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new EmbeddingError(`embedding request timed out after ${timeoutMs} ms`);
      }
      throw new EmbeddingError(`embedding request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** `data[]` of `{ index, embedding }` → unit vectors ordered by `index`. */
function parseVectors(body: unknown, expected: number): Float32Array[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new EmbeddingError("malformed embedding response: wrong number of vectors");
  }
  const ordered = [...data].sort((a, b) => Number(a?.index) - Number(b?.index));
  let dims: number | null = null;
  return ordered.map((item) => {
    const embedding = item?.embedding;
    if (!Array.isArray(embedding) || embedding.length === 0 || !embedding.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError("malformed embedding response: bad vector");
    }
    if (dims !== null && embedding.length !== dims) {
      throw new EmbeddingError("malformed embedding response: vectors differ in length");
    }
    dims = embedding.length;
    return normalise(embedding);
  });
}

function normalise(values: number[]): Float32Array {
  const norm = Math.sqrt(values.reduce((s, x) => s + x * x, 0));
  const out = new Float32Array(values.length);
  // An all-zero vector stays zero (it compares as unrelated to everything).
  if (norm === 0) return out;
  for (let i = 0; i < values.length; i++) out[i] = values[i]! / norm;
  return out;
}
