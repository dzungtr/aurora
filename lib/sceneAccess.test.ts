import { describe, expect, it } from "bun:test";
import { isAllowedOrigin, mintSceneToken, SCENE_TOKEN_TTL_MS, verifySceneToken } from "./sceneAccess";

describe("scene tokens", () => {
  const path = "/scene/modules/s/a";

  it("admit one module for a short time", () => {
    const token = mintSceneToken(path, 1000);
    expect(verifySceneToken(path, token, 1000 + SCENE_TOKEN_TTL_MS)).toBe(true);
    expect(verifySceneToken(path, token, 1001 + SCENE_TOKEN_TTL_MS)).toBe(false);
    expect(verifySceneToken("/scene/modules/s/b", token, 1000)).toBe(false);
  });

  it("cannot have their expiry extended", () => {
    const [, mac] = mintSceneToken(path, 1000).split(".");
    expect(verifySceneToken(path, `${Number.MAX_SAFE_INTEGER}.${mac}`, 1000)).toBe(false);
    expect(verifySceneToken(path, null, 1000)).toBe(false);
  });
});

describe("isAllowedOrigin", () => {
  it("allows no origin, the served host and the configured public URL only", () => {
    expect(isAllowedOrigin(null, "127.0.0.1:7634")).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:7634", "127.0.0.1:7634")).toBe(true);
    expect(isAllowedOrigin("https://aurora.test", "127.0.0.1:7634", "https://aurora.test/base/")).toBe(true);
    for (const origin of ["http://127.0.0.1:7914", "http://aurora.test", "null", ""]) {
      expect(isAllowedOrigin(origin, "127.0.0.1:7634", "https://aurora.test")).toBe(false);
    }
  });
});
