import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchIndex, SEARCH_SCHEMA_VERSION, searchIndexPath, ftsQuery, type IndexDoc } from "./searchIndex";

const dirs: string[] = [];
function freshPath() {
  const dir = mkdtempSync(join(tmpdir(), "aurora-search-index-"));
  dirs.push(dir);
  return searchIndexPath(dir);
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function doc(over: Partial<IndexDoc> = {}): IndexDoc {
  return {
    session_id: "s1",
    artifact_id: "a1",
    type: "markdown",
    title: "Retention",
    session_title: "Session one",
    updated_at: "2026-01-01T00:00:00.000Z",
    content_hash: "h1",
    chunks: [{ chunk_no: 0, text: "channel artifacts are deleted after thirty days" }],
    ...over,
  };
}

describe("SearchIndex", () => {
  it("creates its file (and directory) at the given path", () => {
    const path = freshPath();
    new SearchIndex(path).close();
    expect(existsSync(path)).toBe(true);
  });

  it("upsert returns true for new content and false when the content hash is unchanged", () => {
    const index = new SearchIndex(freshPath());
    expect(index.upsertArtifact(doc())).toBe(true);
    expect(index.upsertArtifact(doc({ title: "ignored: hash equal" }))).toBe(false);
    expect(index.keywordSearch("retention", {}, 10)[0]!.title).toBe("Retention");
    expect(index.upsertArtifact(doc({ content_hash: "h2", chunks: [{ chunk_no: 0, text: "brand new words" }] }))).toBe(true);
    expect(index.keywordSearch("thirty", {}, 10)).toEqual([]);
    expect(index.keywordSearch("brand", {}, 10)).toHaveLength(1);
  });

  it("records state per artifact in entries()", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    expect(index.entries()).toEqual([
      { session_id: "s1", artifact_id: "a1", type: "markdown", content_hash: "h1", text_model: null, image_model: null },
    ]);
  });

  it("removeArtifact and removeSession drop rows and keyword matches", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    index.upsertArtifact(doc({ artifact_id: "a2", content_hash: "h2" }));
    index.upsertArtifact(doc({ session_id: "s2", content_hash: "h3" }));
    index.removeArtifact("s1", "a1");
    expect(index.entries().map((e) => `${e.session_id}/${e.artifact_id}`)).toEqual(["s1/a2", "s2/a1"]);
    index.removeSession("s1");
    expect(index.entries().map((e) => `${e.session_id}/${e.artifact_id}`)).toEqual(["s2/a1"]);
    expect(index.keywordSearch("thirty", {}, 10)).toHaveLength(1);
  });

  it("filters by session and type, and honours the chunk limit", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    index.upsertArtifact(doc({ session_id: "s2", type: "mermaid", content_hash: "h2" }));
    expect(index.keywordSearch("thirty", { session_id: "s2" }, 10).map((h) => h.session_id)).toEqual(["s2"]);
    expect(index.keywordSearch("thirty", { type: "markdown" }, 10).map((h) => h.type)).toEqual(["markdown"]);
    expect(index.keywordSearch("thirty", {}, 1)).toHaveLength(1);
  });

  it("matches accented text with a diacritic-free query", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc({ chunks: [{ chunk_no: 0, text: "le café du matin" }] }));
    expect(index.keywordSearch("cafe", {}, 10)).toHaveLength(1);
  });

  it("never parses user input as FTS5 syntax", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc({ chunks: [{ chunk_no: 0, text: "release notes for ticket 98" }] }));
    for (const hostile of ['"', 'a"b', "AND", "NOT x", "OR", "NEAR(a b)", "title:release", "release*", "(", "-", "^release"]) {
      expect(() => index.keywordSearch(hostile, {}, 10)).not.toThrow();
    }
    expect(index.keywordSearch("NOT release", {}, 10)).toHaveLength(1); // plain OR of two terms
    expect(ftsQuery('say "hi" now')).toBe('"say" OR """hi""" OR "now"');
    expect(ftsQuery("   ")).toBeNull();
    expect(index.keywordSearch("   ", {}, 10)).toEqual([]);
  });

  it("orders by relevance, best first", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc({ artifact_id: "weak", content_hash: "w", title: "x", chunks: [{ chunk_no: 0, text: "pruning is mentioned once among many other unrelated filler words here" }] }));
    index.upsertArtifact(doc({ artifact_id: "strong", content_hash: "s", title: "y", chunks: [{ chunk_no: 0, text: "pruning pruning pruning" }] }));
    expect(index.keywordSearch("pruning", {}, 10).map((h) => h.artifact_id)).toEqual(["strong", "weak"]);
  });

  it("drops and recreates its tables on a schema version mismatch", () => {
    const path = freshPath();
    const first = new SearchIndex(path);
    first.upsertArtifact(doc());
    first.close();

    const raw = new Database(path);
    raw.exec(`PRAGMA user_version = ${SEARCH_SCHEMA_VERSION + 1}`);
    raw.close();

    const second = new SearchIndex(path);
    expect(second.entries()).toEqual([]);
    expect(second.upsertArtifact(doc())).toBe(true);
    second.close();

    const third = new SearchIndex(path);
    expect(third.entries()).toHaveLength(1); // same version: data kept
  });
});

const vec = (...xs: number[]) => {
  const n = Math.sqrt(xs.reduce((s, x) => s + x * x, 0));
  return new Float32Array(xs.map((x) => x / n));
};
const twoChunks = [
  { chunk_no: 0, text: "first chunk" },
  { chunk_no: 1, text: "second chunk" },
];

describe("SearchIndex vectors", () => {
  it("setTextVectors records vectors and the model; returns false and writes nothing on a hash mismatch", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc({ chunks: twoChunks }));
    expect(index.setTextVectors("s1", "a1", "stale-hash", "m1", [vec(1, 0), vec(0, 1)])).toBe(false);
    expect(index.entries()[0]!.text_model).toBeNull();
    expect(index.hasVectors("m1")).toBe(false);
    expect(index.setTextVectors("s1", "a1", "h1", "m1", [vec(1, 0), vec(0, 1)])).toBe(true);
    expect(index.entries()[0]!.text_model).toBe("m1");
    expect(index.hasVectors("m1")).toBe(true);
    expect(index.hasVectors("other")).toBe(false);
  });

  it("returns false for an artifact that is not in the index, and for a vector count that is not the chunk count", () => {
    const index = new SearchIndex(freshPath());
    expect(index.setTextVectors("s1", "gone", "h1", "m1", [vec(1, 0)])).toBe(false);
    index.upsertArtifact(doc({ chunks: twoChunks }));
    expect(index.setTextVectors("s1", "a1", "h1", "m1", [vec(1, 0)])).toBe(false);
    expect(index.hasVectors("m1")).toBe(false);
  });

  it("a content change discards vectors; the same hash keeps them", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    index.setTextVectors("s1", "a1", "h1", "m1", [vec(1, 0)]);
    index.upsertArtifact(doc());
    expect(index.hasVectors("m1")).toBe(true);
    index.upsertArtifact(doc({ content_hash: "h2" }));
    expect(index.hasVectors("m1")).toBe(false);
    expect(index.entries()[0]!.text_model).toBeNull();
  });

  it("vectorSearch ranks chunks by cosine, best first, within filters and the limit", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc({ artifact_id: "near", content_hash: "n", chunks: [{ chunk_no: 0, text: "near text" }] }));
    index.upsertArtifact(doc({ artifact_id: "mid", content_hash: "m", chunks: [{ chunk_no: 0, text: "mid text" }] }));
    index.upsertArtifact(doc({ artifact_id: "far", session_id: "s2", type: "mermaid", content_hash: "f", chunks: [{ chunk_no: 0, text: "far text" }] }));
    index.setTextVectors("s1", "near", "n", "m1", [vec(1, 0.1)]);
    index.setTextVectors("s1", "mid", "m", "m1", [vec(1, 1)]);
    index.setTextVectors("s2", "far", "f", "m1", [vec(0, 1)]);
    const q = vec(1, 0);
    const hits = index.vectorSearch(q, "m1", {}, 10);
    expect(hits.map((h) => h.artifact_id)).toEqual(["near", "mid", "far"]);
    expect(hits[0]).toMatchObject({ session_id: "s1", type: "markdown", title: "Retention", kind: "text", text: "near text" });
    expect(index.vectorSearch(q, "m1", { session_id: "s2" }, 10).map((h) => h.artifact_id)).toEqual(["far"]);
    expect(index.vectorSearch(q, "m1", { type: "markdown" }, 10).map((h) => h.artifact_id)).toEqual(["near", "mid"]);
    expect(index.vectorSearch(q, "m1", {}, 2).map((h) => h.artifact_id)).toEqual(["near", "mid"]);
  });

  it("vectorSearch never compares against vectors from another model, nor of another length", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    index.setTextVectors("s1", "a1", "h1", "old-model", [vec(1, 0)]);
    expect(index.vectorSearch(vec(1, 0), "new-model", {}, 10)).toEqual([]);
    expect(index.vectorSearch(vec(1, 0, 0), "old-model", {}, 10)).toEqual([]);
  });

  it("counts reports indexed and embedded-for-the-model artifacts", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    index.upsertArtifact(doc({ artifact_id: "a2", content_hash: "h2" }));
    index.setTextVectors("s1", "a1", "h1", "m1", [vec(1, 0)]);
    expect(index.counts("m1", false)).toEqual({ indexed: 2, embedded: 1 });
    expect(index.counts("m2", false)).toEqual({ indexed: 2, embedded: 0 });
  });

  it("removing an artifact removes its vectors", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc());
    index.setTextVectors("s1", "a1", "h1", "m1", [vec(1, 0)]);
    index.removeArtifact("s1", "a1");
    expect(index.hasVectors("m1")).toBe(false);
    expect(index.vectorSearch(vec(1, 0), "m1", {}, 10)).toEqual([]);
  });
});

describe("SearchIndex image vectors", () => {
  const imageDoc = (over: Partial<IndexDoc> = {}) =>
    doc({ artifact_id: "img", type: "image", title: "IMG_0042", content_hash: "ih", chunks: [{ chunk_no: 0, text: "IMG_0042" }], ...over });

  it("setImageVector records the vector and the model; false and nothing written on a hash mismatch or a missing artifact", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(imageDoc());
    expect(index.setImageVector("s1", "img", "stale", "m1", vec(1, 0))).toBe(false);
    expect(index.entries()[0]!.image_model).toBeNull();
    expect(index.vectorSearch(vec(1, 0), "m1", {}, 10)).toEqual([]);
    expect(index.setImageVector("s1", "img", "ih", "m1", vec(1, 0))).toBe(true);
    expect(index.entries()[0]!.image_model).toBe("m1");
    expect(index.setImageVector("s1", "gone", "ih", "m1", vec(1, 0))).toBe(false);
  });

  it("vectorSearch returns an image vector with kind image, in the same ranked list as chunk vectors", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(doc({ chunks: [{ chunk_no: 0, text: "text hit" }] }));
    index.upsertArtifact(imageDoc());
    index.setTextVectors("s1", "a1", "h1", "m1", [vec(1, 1)]);
    index.setTextVectors("s1", "img", "ih", "m1", [vec(0, 1)]);
    index.setImageVector("s1", "img", "ih", "m1", vec(1, 0.1));
    const hits = index.vectorSearch(vec(1, 0), "m1", {}, 10);
    expect(hits.map((h) => [h.artifact_id, h.kind])).toEqual([
      ["img", "image"],
      ["a1", "text"],
      ["img", "text"],
    ]);
    expect(hits[0]).toMatchObject({ type: "image", title: "IMG_0042", session_id: "s1" });
    expect(index.vectorSearch(vec(1, 0), "m1", { type: "image" }, 10).map((h) => h.kind)).toEqual(["image", "text"]);
  });

  it("an image vector is never compared with a query from another model or of another length", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(imageDoc());
    index.setImageVector("s1", "img", "ih", "old-model", vec(1, 0));
    expect(index.vectorSearch(vec(1, 0), "new-model", {}, 10)).toEqual([]);
    expect(index.vectorSearch(vec(1, 0, 0), "old-model", {}, 10)).toEqual([]);
    expect(index.vectorSearch(vec(1, 0), "old-model", {}, 10).map((h) => h.kind)).toEqual(["image"]);
  });

  it("a content change discards the image vector; removing the artifact removes it", () => {
    const index = new SearchIndex(freshPath());
    index.upsertArtifact(imageDoc());
    index.setImageVector("s1", "img", "ih", "m1", vec(1, 0));
    index.upsertArtifact(imageDoc({ content_hash: "ih2" }));
    expect(index.entries()[0]!.image_model).toBeNull();
    expect(index.vectorSearch(vec(1, 0), "m1", {}, 10)).toEqual([]);
    index.setImageVector("s1", "img", "ih2", "m1", vec(1, 0));
    index.removeArtifact("s1", "img");
    expect(index.vectorSearch(vec(1, 0), "m1", {}, 10)).toEqual([]);
  });
});
