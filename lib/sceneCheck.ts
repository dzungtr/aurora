/**
 * Scene check (spec #132, D3): can this source be stored as a Scene? Parses
 * with Bun's scanner and never runs the code. The import check is guidance for
 * agents (a computed `import(url)` is invisible here); the sandboxed scene
 * page is the security boundary (ADR-0014).
 */

/** Cap on scene source, so one `read_artifact` call returns the whole scene. */
export const SCENE_SOURCE_CAP_BYTES = 256 * 1024;

export interface SceneError {
  message: string;
  /** 1-based, present for parse errors */
  line?: number;
  column?: number;
}

export type SceneCheckResult = { ok: true } | { ok: false; errors: SceneError[] };

const transpiler = new Bun.Transpiler({ loader: "js" });

export function checkScene(code: string): SceneCheckResult {
  const bytes = Buffer.byteLength(code);
  if (bytes > SCENE_SOURCE_CAP_BYTES) {
    return fail(`Scene source is ${bytes} bytes, over the ${SCENE_SOURCE_CAP_BYTES / 1024} KiB cap.`);
  }
  let scan: ReturnType<typeof transpiler.scan>;
  try {
    scan = transpiler.scan(code);
  } catch (err) {
    // One error is thrown as itself, several as an AggregateError.
    const all = err instanceof AggregateError ? err.errors : [err];
    return {
      ok: false,
      errors: all.map((e: { message?: string; position?: { line: number; column: number } | null }) => ({
        message: e.message ?? String(e),
        ...(e.position ? { line: e.position.line, column: e.position.column } : {}),
      })),
    };
  }
  const errors: SceneError[] = scan.imports
    .filter(({ path }) => !isAllowedImport(path))
    .map(({ path }) => ({ message: `Import "${path}" is not allowed: a scene may import only "three" and "three/addons/*".` }));
  if (!scan.exports.includes("default")) {
    errors.push({ message: "Missing default export: export default the function that builds the scene." });
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function isAllowedImport(path: string): boolean {
  return path === "three" || (path.startsWith("three/addons/") && !path.split("/").includes(".."));
}

function fail(message: string): SceneCheckResult {
  return { ok: false, errors: [{ message }] };
}
