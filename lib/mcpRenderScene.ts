/** The render_scene MCP tool (spec #132, D4), registered only when a browser is configured. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ArtifactStore } from "./artifactStore";
import {
  SCENE_RENDER_LIMIT_MS,
  SCENE_RENDER_MAX_SIZE,
  SCENE_RENDER_MAX_TIMES,
  type RenderResult,
  type SceneRenderer,
} from "./sceneRenderer";

const RENDER_SCENE_DESCRIPTION = `Render a stored scene in a headless browser and return a still (PNG) for each time, plus runtime errors with the time they happened. Use it after push_scene: look at the stills, fix the code, push the same artifact_id and render again. Stills are not stored.

The status is ok, error (some times may still have stills) or timeout: a call ends within ${SCENE_RENDER_LIMIT_MS / 1000} seconds. The browser draws with software WebGL, so it is slower than the human's.`;

const size = (fallback: number) =>
  z.number().int().min(1).max(SCENE_RENDER_MAX_SIZE).default(fallback).describe(`Pixels, default ${fallback}`);

const toolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });

/** No structuredContent: clients that prefer it would drop the images. */
function renderContent({ status, stills, errors }: RenderResult) {
  const lines = errors.map((e) => `- ${e.t === undefined ? "while loading" : `t=${e.t}s`}: ${e.message}`);
  return [
    { type: "text" as const, text: [`Status: ${status}`, ...lines].join("\n") },
    ...stills.flatMap(({ t, png }) => [
      { type: "text" as const, text: `Still at t=${t}s:` },
      { type: "image" as const, data: png, mimeType: "image/png" },
    ]),
  ];
}

export function registerRenderSceneTool(server: McpServer, store: ArtifactStore, renderScene: SceneRenderer) {
  server.registerTool(
    "render_scene",
    {
      title: "Render Three.js scene",
      description: RENDER_SCENE_DESCRIPTION,
      inputSchema: {
        session_id: z.string().describe("Session holding the scene"),
        artifact_id: z.string().describe("The scene's artifact_id"),
        times: z
          .array(z.number().min(0))
          .min(1)
          .max(SCENE_RENDER_MAX_TIMES)
          .optional()
          .describe("Seconds, up to the scene's duration. Default: start, middle and near end, or 0 for a static scene"),
        width: size(768),
        height: size(432),
      },
    },
    async ({ session_id, artifact_id, times, width, height }) => {
      try {
        const artifact = await store.getArtifact(session_id, artifact_id);
        if (artifact?.meta.type !== "scene") return toolError(`No scene ${artifact_id} in session ${session_id}.`);
        return { content: renderContent(await renderScene(artifact.content, { times, width, height })) };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
