import { describe, it, expect } from "bun:test";
import { deletePrompt } from "./sceneAssets";

describe("deletePrompt", () => {
  const artifacts: Parameters<typeof deletePrompt>[0] = [
    { artifact_id: "m1", type: "asset" },
    { artifact_id: "s1", type: "scene", assets: { ship: "m1", again: "m1" } },
    { artifact_id: "s2", type: "scene", assets: { ship: "m1" } },
    { artifact_id: "s3", type: "scene" },
  ];

  it("says how many scenes use the artifact", () => {
    expect(deletePrompt(artifacts, "m1", "Ship")).toBe(
      'Delete artifact "Ship" from this session? 2 scenes use it and will show an error.'
    );
    expect(deletePrompt(artifacts.slice(0, 2), "m1", "Ship")).toContain("1 scene uses it and will show an error.");
  });

  it("is the plain question when no scene does", () => {
    expect(deletePrompt(artifacts, "s3", "Fleet")).toBe('Delete artifact "Fleet" from this session?');
  });
});
