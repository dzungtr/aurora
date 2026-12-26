/** The render_scene MCP tool (spec #132, D4), registered only when a browser is configured. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ArtifactStore } from "./artifactStore";
import { isModelFormat } from "./assetCheck";
import { MODEL_ASSET_NAME, modelViewerSource } from "./modelViewerSource";
import {
  SCENE_RENDER_LIMIT_MS,
  SCENE_RENDER_MAX_SIZE,
  SCENE_RENDER_MAX_TIMES,
  type RenderRequest,
  type RenderResult,
  type SceneRenderer,
} from "./sceneRenderer";

const RENDER_SCENE_DESCRIPTION = `Render a stored scene or model in a headless browser and return a still (PNG) for each time, plus runtime errors with the time they happened. Use it after push_scene: look at the stills, fix the code, push the same artifact_id and render again. A scene gets the assets it declares. Stills are not stored.

The artifact_id of a model asset (glb, stl, obj, ply) renders it in the same viewer a person sees, to check an export without writing a scene: lit neutrally, turned by its up axis, static, with the whole model in view. An hdr asset cannot be rendered on its own.

camera looks at the scene from elsewhere, to find what the scene's own camera hides; the stored scene is not changed. front looks along -Z, side along -X and top along -Y (with -Z at the top of the picture), each fitted to everything visible at that time, so a sky dome or a large ground plane makes the rest small; these three are drawn without the scene's fog. A { position, target } is in world coordinates and used as given, within the scene camera's near and far planes. A custom render() must draw with the returned camera.

The status is ok, error (some times may still have stills) or timeout: a call ends within ${SCENE_RENDER_LIMIT_MS / 1000} seconds. The browser draws with software WebGL, so it is slower than the human's.`;

const size = (fallback: number) =>
  z.number().int().min(1).max(SCENE_RENDER_MAX_SIZE).default(fallback).describe(`Pixels, default ${fallback}`);

const point = z
  .array(z.number())
  .length(3)
  .transform((v) => v as [number, number, number]);

const camera = z
  .union([
    z.enum(["scene", "front", "side", "top"]),
    z
      .strictObject({ position: point, target: point })
      .refine(({ position, target }) => position.some((v, i) => v !== target[i]), "position and target must differ"),
  ])
  .optional()
  .describe('"scene" (default), "front", "side", "top", or { position: [x,y,z], target: [x,y,z] }');

const toolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });

type Target = { code: string; assets?: RenderRequest["assets"] } | { refusal: string };

/** The code to run for an artifact and the files it loads: a scene's own, or the viewer of a model asset. */
async function renderTarget(store: ArtifactStore, sessionId: string, artifactId: string): Promise<Target> {
  const artifact = await store.getArtifact(sessionId, artifactId);
  if (artifact?.meta.type === "scene") {
    const declared = artifact.meta.assets;
    if (!declared) return { code: artifact.content };
    const assets = async () => {
      const files = Object.entries(declared).map(async ([name, id]) => [name, await store.sceneAsset(sessionId, id)]);
      return Object.fromEntries(await Promise.all(files));
    };
    return { code: artifact.content, assets };
  }
  if (artifact?.meta.type !== "asset") return { refusal: `No scene or model ${artifactId} in session ${sessionId}.` };
  const { format, up } = artifact.meta;
  if (!format || (await store.blobPath(sessionId, artifactId)) === null) {
    return { refusal: `The file of asset ${artifactId} is missing. Push it again with push_asset.` };
  }
  if (!isModelFormat(format)) {
    return {
      refusal:
        `Asset ${artifactId} is an .${format} lighting file, which shows nothing on its own. ` +
        "Load it in a scene, named in push_scene's assets, and render that scene.",
    };
  }
  return {
    code: modelViewerSource(format, up ?? "y"),
    assets: async () => ({ [MODEL_ASSET_NAME]: await store.sceneAsset(sessionId, artifactId) }),
  };
}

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
      title: "Render a scene or a model",
      description: RENDER_SCENE_DESCRIPTION,
      inputSchema: {
        session_id: z.string().describe("Session holding the scene or model"),
        artifact_id: z.string().describe("The artifact_id of a scene or of a model asset"),
        times: z
          .array(z.number().min(0))
          .min(1)
          .max(SCENE_RENDER_MAX_TIMES)
          .optional()
          .describe("Seconds, up to the scene's duration. Default: start, middle and near end, or 0 for a static scene"),
        camera,
        width: size(768),
        height: size(432),
      },
    },
    async ({ session_id, artifact_id, times, camera, width, height }) => {
      try {
        const target = await renderTarget(store, session_id, artifact_id);
        if ("refusal" in target) return toolError(target.refusal);
        const { code, assets } = target;
        return { content: renderContent(await renderScene(code, { times, camera, width, height, assets })) };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
