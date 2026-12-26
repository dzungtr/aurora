/**
 * The one way a file that has arrived becomes an asset, whether push_asset read
 * it or it was sent to an upload link.
 */
import type { ArtifactStore } from "./artifactStore";
import { checkAsset } from "./assetCheck";
import { artifactEvent, type LiveBus } from "./liveBus";
import type { PendingPush } from "./pendingUploads";
import { sessionPath } from "./routePaths";

export interface AssetPushDeps {
  store: ArtifactStore;
  liveBus: LiveBus | undefined;
  /** Public base address for deep links. */
  baseUrl: string;
}

/** Check the bytes and store them. Nothing is stored when `ok` is false. */
export async function storeAsset({ store, liveBus, baseUrl }: AssetPushDeps, push: PendingPush, bytes: Uint8Array) {
  const check = checkAsset(push.format, bytes);
  if (!check.ok) return { ok: false as const, message: `${check.message} Nothing was stored.` };
  const result = await store.pushAsset({ ...push, bytes });
  liveBus?.broadcast(artifactEvent(result));
  return { ok: true as const, result, deep_link: `${baseUrl}${sessionPath(push.session_id)}` };
}
