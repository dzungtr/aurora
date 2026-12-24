import { describe, expect, it } from "bun:test";
import { checkScene, SCENE_SOURCE_CAP_BYTES } from "./sceneCheck";

const OK = "import * as THREE from 'three';\nexport default function () {}";

function errorsOf(code: string) {
  const result = checkScene(code);
  if (result.ok) throw new Error("expected the check to fail");
  return result.errors;
}

describe("checkScene", () => {
  it("accepts a module with a default export importing three and addons", () => {
    expect(
      checkScene(
        "import * as THREE from 'three';\n" +
          "import { OrbitControls } from 'three/addons/controls/OrbitControls.js';\n" +
          "export const duration = 10;\nexport default async function () { await import('three') }"
      )
    ).toEqual({ ok: true });
    expect(checkScene("const f = () => {};\nexport { f as default };")).toEqual({ ok: true });
  });

  it("reports a syntax error with line and column", () => {
    const [error] = errorsOf("export default function () {\n  if (1) {\n");
    expect(error!.message).toContain("Unexpected end of file");
    expect(error!.line).toBeGreaterThan(1);
    expect(error!.column).toBeGreaterThan(0);
  });

  it("reports every error when the parser returns a group", () => {
    const errors = errorsOf("const a = 1; const a = 2; export default a; let b = ;");
    expect(errors.length).toBe(2);
    expect(errors[0]).toMatchObject({ line: 1 });
  });

  it("rejects a missing default export", () => {
    expect(errorsOf("export const duration = 1;")[0]!.message).toContain("default export");
  });

  for (const [label, code, name] of [
    ["static", "import x from 'lodash';\nexport default function () {}", "lodash"],
    ["re-export", "export * from 'd3';\nexport default function () {}", "d3"],
    ["dynamic", "export default () => import('https://cdn.test/a.js')", "https://cdn.test/a.js"],
    ["sub-path of three", "import x from 'three/webgpu';\nexport default x", "three/webgpu"],
    ["escaping addons", "import x from 'three/addons/../x.js';\nexport default x", "three/addons/../x.js"],
  ]) {
    it(`rejects a disallowed ${label} import by name`, () => {
      expect(errorsOf(code!)[0]!.message).toContain(`"${name}"`);
    });
  }

  it("caps the source at 256 KiB, counted in bytes", () => {
    const pad = (bytes: number) => `${OK}\n//${"x".repeat(bytes - Buffer.byteLength(OK) - 3)}`;
    expect(checkScene(pad(SCENE_SOURCE_CAP_BYTES))).toEqual({ ok: true });
    expect(errorsOf(pad(SCENE_SOURCE_CAP_BYTES + 1))[0]!.message).toContain("256 KiB");
    expect(errorsOf(`${OK}\n//${"é".repeat(SCENE_SOURCE_CAP_BYTES / 2)}`)[0]!.message).toContain("256 KiB");
  });

  it("never runs the code", () => {
    const g = globalThis as Record<string, unknown>;
    checkScene("globalThis.__sceneRan = true; export default function () {}");
    expect(g.__sceneRan).toBeUndefined();
  });
});
