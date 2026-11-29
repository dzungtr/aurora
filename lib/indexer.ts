import { createHash } from "node:crypto";
import { chunksFor } from "./artifactText";
import type { ArtifactStore } from "./artifactStore";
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
  /** Embedding client, or null when embedding is off (always null until semantic search lands). */
  embedding: null;
  log?: (message: string) => void;
}

export class Indexer {
  private readonly store: ArtifactStore;
  private readonly index: SearchIndex;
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
    const keys = new Set((await this.walk()).map(keyOf));
    const indexed = this.index.entries().filter((e) => keys.has(keyOf(e))).length;
    return {
      state: this.reindexRun === null ? "idle" : "running",
      total: keys.size,
      indexed,
      embedded: 0,
      pending: 0,
      model: null,
      images: false,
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
  private async walk(): Promise<{ session_id: string; artifact_id: string }[]> {
    const out: { session_id: string; artifact_id: string }[] = [];
    for (const session of await this.store.listSessions()) {
      for (const meta of await this.store.listArtifacts(session.session_id)) {
        if (!UNINDEXED_TYPES.has(meta.type)) out.push({ session_id: session.session_id, artifact_id: meta.artifact_id });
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
      meta === null || meta.type === "audio" || meta.type === "video" || meta.type === "image"
        ? ""
        : ((await this.store.getArtifact(session_id, artifact_id))?.content ?? "");
    const chunks = meta === null ? [] : chunksFor(meta, content);
    if (meta === null || chunks.length === 0) {
      this.index.removeArtifact(session_id, artifact_id);
      return;
    }
    const session = await this.store.getSession(session_id);
    this.index.upsertArtifact({
      session_id,
      artifact_id,
      type: meta.type,
      title: meta.title,
      session_title: session?.title ?? session_id,
      updated_at: meta.updated_at,
      content_hash: contentHash(meta, content),
      chunks,
    });
  }
}

function keyOf(ref: { session_id: string; artifact_id: string }): string {
  return `${ref.session_id}/${ref.artifact_id}`;
}

/** SHA-256 of `title + "\n" + content` for text types; of `title + "\n" + updated_at + "\n" + size` for images. */
export function contentHash(
  meta: { type: string; title: string; updated_at: string; size?: number },
  content: string
): string {
  const input =
    meta.type === "image" ? `${meta.title}\n${meta.updated_at}\n${meta.size}` : `${meta.title}\n${content}`;
  return createHash("sha256").update(input).digest("hex");
}
