import { createHash } from "node:crypto";
import { IMAGE_READ_CAP_BYTES } from "./artifactReads";
import { chunksFor, embedInput } from "./artifactText";
import type { ArtifactStore } from "./artifactStore";
import { INDEX_TIMEOUT_MS, type EmbeddingClient } from "./embeddingClient";
import type { LiveBus } from "./liveBus";
import type { SearchIndex } from "./searchIndex";

/**
 * Indexer (spec #118, D5, ADR-0013): keeps the Search index fed. Subscribed
 * in-process to the live bus, it indexes an artifact after the push that
 * announced it has returned — nothing here runs inside a push, and a failure
 * is logged and swallowed, never surfaced to the push or the process.
 *
 * Reindex is the human-triggered, store-wide repair path: it indexes what is
 * missing or changed and removes entries for artifacts no longer in the
 * store. It never runs at startup or on a timer.
 */

/** What Reindex and the index status route report (spec #118, data model). */
export interface IndexStatus {
  state: "idle" | "running";
  /** Indexable artifacts in the store (every type except audio and video). */
  total: number;
  /** Indexable artifacts that have keyword rows. */
  indexed: number;
  embedded: number;
  pending: number;
  model: string | null;
  images: boolean;
  last_error: string | null;
}

/** Types the Search index never records. */
const UNINDEXED_TYPES = new Set(["audio", "video"]);

export interface IndexerOptions {
  store: ArtifactStore;
  index: SearchIndex;
  /** Embedding client, or null when embedding is off. */
  embedding: EmbeddingClient | null;
  log?: (message: string) => void;
}

export class Indexer {
  private readonly store: ArtifactStore;
  private readonly index: SearchIndex;
  private readonly embedding: EmbeddingClient | null;
  private readonly log: (message: string) => void;
  /** Tail of the serial work chain: one unit of indexing work runs at a time. */
  private tail: Promise<void> = Promise.resolve();
  private queued = 0;
  private failureCount = 0;
  private lastError: string | null = null;
  /** The running Reindex, or null; at most one at a time. */
  private reindexRun: Promise<void> | null = null;

  constructor(options: IndexerOptions) {
    this.store = options.store;
    this.index = options.index;
    this.embedding = options.embedding;
    this.log = options.log ?? ((m) => console.error(`indexer: ${m}`));
  }

  /** Index every artifact the live bus announces. Returns the unsubscribe function. */
  start(liveBus: LiveBus): () => void {
    return liveBus.subscribe((evt) => {
      void this.indexArtifact(evt.session_id, evt.artifact_id);
    });
  }

  /**
   * Bring the index in line with the store for one artifact: absent, audio or
   * video → no index entry; otherwise keyword rows for the current content.
   * Serialised behind earlier work; never rejects.
   */
  indexArtifact(session_id: string, artifact_id: string): Promise<void> {
    this.queued++;
    const run = this.tail.then(async () => {
      try {
        await this.syncArtifact(session_id, artifact_id);
      } catch (err) {
        this.failureCount++;
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = `${session_id}/${artifact_id}: ${message}`;
        this.log(`failed to index ${session_id}/${artifact_id}: ${message}`);
      } finally {
        this.queued--;
      }
    });
    this.tail = run;
    return run;
  }

  /**
   * Start a Reindex unless one is running, and return the status right away.
   * The run indexes every artifact whose keyword rows are missing or stale,
   * then drops index entries for artifacts the walk did not find in the store.
   */
  async reindex(): Promise<IndexStatus> {
    if (this.reindexRun === null) {
      this.lastError = null;
      this.reindexRun = this.runReindex().finally(() => {
        this.reindexRun = null;
      });
    }
    return this.status();
  }

  /** Current counts, read from the store and the index. */
  async status(): Promise<IndexStatus> {
    const artifacts = await this.walk();
    const entries = new Map(this.index.entries().map((e) => [keyOf(e), e]));
    const model = this.embedding?.model ?? null;
    const images = this.embedding?.images ?? false;
    let indexed = 0;
    let embedded = 0;
    for (const artifact of artifacts) {
      const entry = entries.get(keyOf(artifact));
      if (!entry) continue;
      indexed++;
      // Embedded: title/text vectors made by the configured model and, when an
      // image vector is wanted for this artifact, an image vector from it too.
      if (model !== null && entry.text_model === model && (!wantsImageVector(artifact, images) || entry.image_model === model)) {
        embedded++;
      }
    }
    return {
      state: this.reindexRun === null ? "idle" : "running",
      total: artifacts.length,
      indexed,
      embedded,
      pending: model === null ? 0 : artifacts.length - embedded,
      model,
      images,
      last_error: this.lastError,
    };
  }

  /** Resolves once queued work and any Reindex have finished. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.reindexRun !== null) await this.reindexRun;
      else if (this.queued > 0) await this.tail;
      else return;
    }
  }

  /** How many indexing attempts have failed since start. */
  get failures(): number {
    return this.failureCount;
  }

  /** Indexable artifacts: sessions most recent first, artifacts in push order. */
  private async walk(): Promise<WalkedArtifact[]> {
    const out: WalkedArtifact[] = [];
    for (const session of await this.store.listSessions()) {
      for (const meta of await this.store.listArtifacts(session.session_id)) {
        if (!UNINDEXED_TYPES.has(meta.type)) {
          out.push({ session_id: session.session_id, artifact_id: meta.artifact_id, type: meta.type, size: meta.size });
        }
      }
    }
    return out;
  }

  private async runReindex(): Promise<void> {
    try {
      const seen = new Set<string>();
      for (const ref of await this.walk()) {
        seen.add(keyOf(ref));
        await this.indexArtifact(ref.session_id, ref.artifact_id);
      }
      // Re-sync each orphan against the store rather than deleting blindly: an
      // artifact pushed after the walk is indexed, not dropped.
      for (const entry of this.index.entries()) {
        if (!seen.has(keyOf(entry))) await this.indexArtifact(entry.session_id, entry.artifact_id);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = `reindex: ${message}`;
      this.log(`reindex failed: ${message}`);
    }
  }

  private async syncArtifact(session_id: string, artifact_id: string): Promise<void> {
    const meta = await this.store.getArtifactMeta(session_id, artifact_id);
    const content =
      meta === null || ["audio", "video", "image", "asset"].includes(meta.type)
        ? ""
        : ((await this.store.getArtifact(session_id, artifact_id))?.content ?? "");
    const chunks = meta === null ? [] : chunksFor(meta, content);
    if (meta === null || chunks.length === 0) {
      this.index.removeArtifact(session_id, artifact_id);
      return;
    }
    const session = await this.store.getSession(session_id);
    const sessionTitle = session?.title ?? session_id;
    const hash = contentHash(meta, content);
    this.index.upsertArtifact({
      session_id,
      artifact_id,
      type: meta.type,
      title: meta.title,
      session_title: sessionTitle,
      updated_at: meta.updated_at,
      content_hash: hash,
      chunks,
    });
    // Keyword rows are in; only now does anything touch the network. Vectors
    // are requested when missing or made by another model — an unchanged,
    // already-embedded artifact costs no request (Reindex relies on this).
    if (this.embedding !== null && this.index.entry(session_id, artifact_id)?.text_model !== this.embedding.model) {
      const vectors = await this.embedding.embedTexts(
        chunks.map((c) => embedInput(sessionTitle, meta.title, c.text)),
        { timeoutMs: INDEX_TIMEOUT_MS }
      );
      // False when the artifact changed or was deleted while the embed was in flight: the vectors are stale.
      this.index.setTextVectors(session_id, artifact_id, hash, this.embedding.model, vectors);
    }
    if (
      this.embedding !== null &&
      wantsImageVector(meta, this.embedding.images) &&
      this.index.entry(session_id, artifact_id)?.image_model !== this.embedding.model
    ) {
      await this.embedImageBytes(session_id, artifact_id, meta, hash, this.embedding);
    }
  }

  /** One image, one request; a failure propagates to `indexArtifact`, which logs and counts it (no retry, D12). */
  private async embedImageBytes(
    session_id: string,
    artifact_id: string,
    meta: { mime?: string },
    hash: string,
    embedding: EmbeddingClient
  ): Promise<void> {
    const path = await this.store.blobPath(session_id, artifact_id);
    if (path === null) return;
    const bytes = await Bun.file(path).bytes();
    // The size in the metadata is the snapshot's; re-check what was actually read.
    if (bytes.byteLength > IMAGE_READ_CAP_BYTES) return;
    const vector = await embedding.embedImage(bytes, meta.mime ?? "application/octet-stream", { timeoutMs: INDEX_TIMEOUT_MS });
    // False when the artifact changed or was deleted while the embed was in flight.
    this.index.setImageVector(session_id, artifact_id, hash, embedding.model, vector);
  }
}

interface WalkedArtifact {
  session_id: string;
  artifact_id: string;
  type: string;
  size?: number;
}

/** An image gets a vector from its bytes when image embedding is on and it is within the inline read cap (D9). */
function wantsImageVector(artifact: { type: string; size?: number }, imagesEnabled: boolean): boolean {
  return imagesEnabled && artifact.type === "image" && (artifact.size ?? 0) <= IMAGE_READ_CAP_BYTES;
}

function keyOf(ref: { session_id: string; artifact_id: string }): string {
  return `${ref.session_id}/${ref.artifact_id}`;
}

/** SHA-256 of `title + "\n" + content` for text types (plus the description when there is one); of `title + "\n" + updated_at + "\n" + size` for images and, with the description, assets. */
export function contentHash(
  meta: { type: string; title: string; updated_at: string; size?: number; description?: string },
  content: string
): string {
  const input =
    meta.type === "image"
      ? `${meta.title}\n${meta.updated_at}\n${meta.size}`
      : meta.type === "asset"
      ? [meta.title, meta.description ?? "", meta.updated_at, meta.size].join("\n")
      : [meta.title, ...(meta.description ? [meta.description] : []), content].join("\n");
  return createHash("sha256").update(input).digest("hex");
}
