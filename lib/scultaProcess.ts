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
  process.once("message", async ({ source, sizeCap }: { source: string; sizeCap: number }) => {
    try {
      const wasm = await Bun.file(wasmFile as unknown as string).bytes();
      const glb = await exportMesh(source, "glb", { scene: true, strict: true, wasm });
      // Checked here, so that an oversized model never reaches the server.
      if (glb.byteLength > sizeCap) {
        process.send!({ ok: false, message: `The built model is ${glb.byteLength} bytes, over the ${sizeCap} byte cap of an asset.` });
      } else {
        process.send!({ ok: true, glb });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.send!(
        err instanceof WebAssembly.RuntimeError
          ? { ok: false, message: `Sculta's engine crashed (${message}). Simplify the model.` }
          : { ok: false, message, fromSculta: true }
      );
    }
  });
}
