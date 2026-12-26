/**
 * One Sculta build, in a process of its own that the builder kills: stopping a
 * worker does not interrupt WebAssembly that is running. The source is
 * untrusted, and the engine has no imports, so a script reaches neither files
 * nor the network.
 */
import { exportMesh } from "sculta-3d/edge";
import wasmFile from "sculta-3d/sculta.wasm" with { type: "file" };

/** The argument that makes aurora's entry point run a build. */
export const SCULTA_BUILD_ARG = "--sculta-build";

/** Takes the source over IPC and answers once; the parent then ends this process. */
export function runScultaBuild(): void {
  process.once("disconnect", () => process.exit());
  process.once("message", async (source: string) => {
    try {
      const wasm = await Bun.file(wasmFile as unknown as string).bytes();
      const glb = await exportMesh(source, "glb", { scene: true, strict: true, wasm });
      process.send!({ ok: true, glb });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.send!({
        ok: false,
        message: err instanceof WebAssembly.RuntimeError ? `Sculta's engine crashed (${message}). Simplify the model.` : message,
      });
    }
  });
}
