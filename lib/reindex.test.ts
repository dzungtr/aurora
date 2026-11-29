import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore, artifactDir } from "./artifactStore";
import { Indexer } from "./indexer";
import { SearchIndex, searchIndexPath } from "./searchIndex";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
const media = (type: "image" | "audio" | "video", mime: string) => ({
  type,
  source: { base64: PNG.toString("base64"), mime },
});

let dir: string;
let store: ArtifactStore;
let index: SearchIndex;
let indexer: Indexer;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aurora-reindex-"));
  store = new ArtifactStore(dir);
  index = new SearchIndex(searchIndexPath(dir));
  indexer = new Indexer({ store, index, embedding: null, log: () => {} });
});

afterEach(() => {
  index.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Gate every unit of indexing work behind a promise so a run stays observable. */
function gateIndexing() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: string[] = [];
  const original = indexer.indexArtifact.bind(indexer);
  indexer.indexArtifact = async (session_id, artifact_id) => {
    calls.push(`${session_id}/${artifact_id}`);
    await gate;
    return original(session_id, artifact_id);
  };
  return { release, calls };
}

/** Count how many upserts actually rewrote rows. */
function countRewrites() {
  const original = index.upsertArtifact.bind(index);
  const counter = { rewrites: 0, calls: 0 };
  index.upsertArtifact = (doc) => {
    counter.calls++;
    const wrote = original(doc);
    if (wrote) counter.rewrites++;
    return wrote;
  };
  return counter;
}

describe("Indexer.status", () => {
  it("reports an idle, empty store", async () => {
    expect(await indexer.status()).toEqual({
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

  it("counts every artifact but audio and video in total, and only indexed ones in indexed", async () => {
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "alpha" });
    await store.pushMermaid({ session_id: "s1", title: "B", code: "graph TD; A-->B" });
    await store.pushMedia({ session_id: "s2", title: "Pic", ...media("image", "image/png") });
    await store.pushMedia({ session_id: "s2", title: "Song", ...media("audio", "audio/mpeg") });
    await store.pushMedia({ session_id: "s2", title: "Clip", ...media("video", "video/mp4") });
    expect(await indexer.status()).toMatchObject({ state: "idle", total: 3, indexed: 0 });
    await indexer.indexArtifact("s1", (await store.listArtifacts("s1"))[0]!.artifact_id);
    expect(await indexer.status()).toMatchObject({ total: 3, indexed: 1 });
  });
});

describe("Indexer.reindex", () => {
  it("returns a running status immediately, then indexes every artifact", async () => {
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "okapi sighting" });
    await store.pushMarkdown({ session_id: "s2", title: "B", content: "tapir sighting" });
    await store.pushMedia({ session_id: "s2", title: "Song", ...media("audio", "audio/mpeg") });
    const { release } = gateIndexing();

    const started = await indexer.reindex();
    expect(started.state).toBe("running");
    expect(started.total).toBe(2);
    expect(started.indexed).toBe(0);
    expect((await indexer.status()).state).toBe("running");

    release();
    await indexer.idle();
    expect(await indexer.status()).toMatchObject({ state: "idle", total: 2, indexed: 2, last_error: null });
    expect(index.keywordSearch("okapi", {}, 5)).toHaveLength(1);
    expect(index.keywordSearch("tapir", {}, 5)).toHaveLength(1);
  });

  it("walks sessions most recent first, artifacts in push order", async () => {
    const a1 = (await store.pushMarkdown({ session_id: "older", title: "O1", content: "x" })).artifact.artifact_id;
    const a2 = (await store.pushMarkdown({ session_id: "older", title: "O2", content: "x" })).artifact.artifact_id;
    await Bun.sleep(5);
    const b1 = (await store.pushMarkdown({ session_id: "newer", title: "N1", content: "x" })).artifact.artifact_id;
    const b2 = (await store.pushMarkdown({ session_id: "newer", title: "N2", content: "x" })).artifact.artifact_id;
    const { release, calls } = gateIndexing();
    await indexer.reindex();
    release();
    await indexer.idle();
    expect(calls.slice(0, 4)).toEqual([`newer/${b1}`, `newer/${b2}`, `older/${a1}`, `older/${a2}`]);
  });

  it("rewrites nothing when run again on a current index", async () => {
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "alpha" });
    await store.pushMedia({ session_id: "s1", title: "Pic", ...media("image", "image/png") });
    await indexer.reindex();
    await indexer.idle();
    const counter = countRewrites();
    await indexer.reindex();
    await indexer.idle();
    expect(counter.calls).toBe(2);
    expect(counter.rewrites).toBe(0);
    expect(await indexer.status()).toMatchObject({ total: 2, indexed: 2 });
  });

  it("reindexes an artifact whose content changed", async () => {
    const { artifact } = await store.pushMarkdown({ session_id: "s1", title: "A", content: "first draft" });
    await indexer.reindex();
    await indexer.idle();
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "second draft", artifact_id: artifact.artifact_id });
    await indexer.reindex();
    await indexer.idle();
    expect(index.keywordSearch("first", {}, 5)).toHaveLength(0);
    expect(index.keywordSearch("second", {}, 5)).toHaveLength(1);
  });

  it("removes index entries for artifacts and sessions no longer in the store", async () => {
    const keep = (await store.pushMarkdown({ session_id: "s1", title: "Keep", content: "keep" })).artifact.artifact_id;
    const gone = (await store.pushMarkdown({ session_id: "s1", title: "Gone", content: "gone" })).artifact.artifact_id;
    await store.pushMarkdown({ session_id: "s2", title: "Lone", content: "lone" });
    await indexer.reindex();
    await indexer.idle();
    expect(index.entries()).toHaveLength(3);

    // pruned straight off disk: no live-bus event, no delete route
    rmSync(artifactDir(dir, "s1", gone), { recursive: true, force: true });
    await store.deleteSession("s2");

    expect(await indexer.status()).toMatchObject({ total: 1, indexed: 1 });
    await indexer.reindex();
    await indexer.idle();
    expect(index.entries().map((e) => `${e.session_id}/${e.artifact_id}`)).toEqual([`s1/${keep}`]);
    expect(await indexer.status()).toMatchObject({ total: 1, indexed: 1 });
  });

  it("indexes artifacts that are missing from an empty index", async () => {
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "alpha" });
    expect(await indexer.status()).toMatchObject({ total: 1, indexed: 0 });
    await indexer.reindex();
    await indexer.idle();
    expect(await indexer.status()).toMatchObject({ total: 1, indexed: 1 });
  });

  it("runs once at a time: a request while running returns the running status and starts nothing", async () => {
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "alpha" });
    await store.pushMarkdown({ session_id: "s1", title: "B", content: "beta" });
    const { release, calls } = gateIndexing();
    const first = await indexer.reindex();
    const second = await indexer.reindex();
    expect(first.state).toBe("running");
    expect(second.state).toBe("running");
    release();
    await indexer.idle();
    expect(calls).toHaveLength(2);
    // a finished run does not block the next
    const third = await indexer.reindex();
    expect(third.state).toBe("running");
    await indexer.idle();
  });

  it("records the last indexing error, and clears it when the next run starts", async () => {
    await store.pushMarkdown({ session_id: "s1", title: "A", content: "alpha" });
    const original = index.upsertArtifact.bind(index);
    index.upsertArtifact = () => {
      throw new Error("disk full");
    };
    await indexer.reindex();
    await indexer.idle();
    const failed = await indexer.status();
    expect(failed.state).toBe("idle");
    expect(failed.last_error).toContain("disk full");
    expect(failed.indexed).toBe(0);

    index.upsertArtifact = original;
    await indexer.reindex();
    await indexer.idle();
    expect(await indexer.status()).toMatchObject({ indexed: 1, last_error: null });
  });
});
