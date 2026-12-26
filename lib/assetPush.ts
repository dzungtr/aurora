/**
 * The one way a file that has arrived becomes an asset, whether push_asset read
 * it or it was sent to an upload link.
 */
import type { ArtifactStore, PushAssetInput } from "./artifactStore";
import { ASSET_FORMATS, checkAsset } from "./assetCheck";
import { artifactEvent, type LiveBus } from "./liveBus";
import type { PendingPush } from "./pendingUploads";
import { sessionPath } from "./routePaths";
import { buildSculta, SCULTA_SOURCE_CAP } from "./scultaBuilder";
import { withoutSourceText } from "./scultaRedact";

/** What push_asset takes: a stored file's format, or Sculta source to build one from. */
export const PUSH_FORMATS = [...ASSET_FORMATS, "sculta"] as const;
export type PushFormat = (typeof PUSH_FORMATS)[number];

export interface AssetPushDeps {
  store: ArtifactStore;
  liveBus: LiveBus | undefined;
  /** Public base address for deep links. */
  baseUrl: string;
  /** The most an asset may hold, a built one included. */
  sizeCap: number;
  /** Time limit of a Sculta build; tests shorten it. */
  buildLimitMs?: number;
  /** Aurora read the file itself, so an error must not quote it. */
  readByAurora?: boolean;
}

type Prepared =
  | { ok: true; file: Pick<PushAssetInput, "format" | "bytes" | "sculta"> }
  | { ok: false; message: string };

/** The file to store: the pushed bytes, or the model built from them. */
async function prepare({ sizeCap, buildLimitMs, readByAurora }: AssetPushDeps, format: PushFormat, bytes: Uint8Array): Promise<Prepared> {
  if (format !== "sculta") {
    const check = checkAsset(format, bytes);
    return check.ok ? { ok: true, file: { format, bytes } } : check;
  }
  if (bytes.byteLength > SCULTA_SOURCE_CAP) {
    return { ok: false, message: `Sculta source may be at most ${SCULTA_SOURCE_CAP / 1024} KiB; this is ${bytes.byteLength} bytes.` };
  }
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, message: "Sculta source must be UTF-8 text." };
  }
  const build = await buildSculta(source, { limitMs: buildLimitMs, sizeCap });
  if (!build.ok) return readByAurora ? { ok: false, message: withoutSourceText(build.message) } : build;
  return { ok: true, file: { format: "glb", bytes: build.glb, sculta: { source: bytes, version: build.version } } };
}

/** Check or build the bytes and store them. Nothing is stored when `ok` is false. */
export async function storeAsset(deps: AssetPushDeps, push: PendingPush, bytes: Uint8Array) {
  const { store, liveBus, baseUrl } = deps;
  const prepared = await prepare(deps, push.format, bytes);
  if (!prepared.ok) return { ok: false as const, message: `${prepared.message} Nothing was stored.` };
  const result = await store.pushAsset({ ...push, ...prepared.file });
  liveBus?.broadcast(artifactEvent(result));
  return { ok: true as const, result, deep_link: `${baseUrl}${sessionPath(push.session_id)}` };
}
