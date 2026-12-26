/**
 * The link between a scene and the assets it uses (spec #149, D3 to D5, D14).
 * The browser imports this too, so it may import types only.
 */
import type { ArtifactStore } from "./artifactStore";

export const SCENE_MAX_ASSETS = 8;

/** Images count as assets a scene can use, as textures. */
export const isSceneAssetType = (type: string) => type === "asset" || type === "image";

interface Linked {
  artifact_id: string;
  type: string;
  assets?: Record<string, string>;
}

/** The scenes among one session's artifacts that use an artifact. */
export function scenesUsing<T extends Linked>(artifacts: T[], artifactId: string): T[] {
  return artifacts.filter((a) => a.type === "scene" && Object.values(a.assets ?? {}).includes(artifactId));
}

/** What the browser asks before it deletes an artifact. */
export function deletePrompt(artifacts: Linked[], artifactId: string, title: string): string {
  const question = `Delete artifact "${title}" from this session?`;
  const count = scenesUsing(artifacts, artifactId).length;
  if (count === 0) return question;
  return `${question} ${count === 1 ? "1 scene uses" : `${count} scenes use`} it and will show an error.`;
}

const IDENTIFIER = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
const RESERVED = new Set(
  ("arguments await break case catch class const continue debugger default delete do else enum eval export extends " +
    "false finally for function if implements import in instanceof interface let new null package private protected " +
    "public return static super switch this throw true try typeof var void while with yield").split(" ")
);

/** Why a scene cannot be pushed with these assets, or null when it can. */
export async function sceneAssetsError(
  store: ArtifactStore,
  sessionId: string,
  assets: Record<string, string>,
  sizeCap: number
): Promise<string | null> {
  const entries = Object.entries(assets);
  if (entries.length > SCENE_MAX_ASSETS) {
    return `A scene can use at most ${SCENE_MAX_ASSETS} assets; got ${entries.length}.`;
  }
  let total = 0;
  for (const [name, id] of entries) {
    if (!IDENTIFIER.test(name) || RESERVED.has(name)) {
      return `Asset name "${name}" is not a JavaScript identifier; the scene's code reads it as assets.<name>.`;
    }
    const meta = await store.getArtifactMeta(sessionId, id);
    if (!meta) return `Asset "${name}": there is no artifact ${id} in session ${sessionId}.`;
    const file = await store.sceneAsset(sessionId, id);
    if (!file) {
      return `Asset "${name}": artifact ${id} is of type ${meta.type}; a scene can use assets and images only.`;
    }
    total += file.bytes.byteLength;
    if (total > sizeCap) {
      return `A scene's assets are capped at ${sizeCap / 1048576} MiB in total, and these are larger.`;
    }
  }
  return null;
}
