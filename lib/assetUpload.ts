/** The HTTP end of an upload link: `curl -T file <link>`. */
import type { ArtifactStore } from "./artifactStore";
import { MediaSizeCapError } from "./artifactStore";
import { storeAsset } from "./assetPush";
import type { LiveBus } from "./liveBus";
import type { UploadLinks } from "./pendingUploads";

const answer = (status: number, body: object) => new Response(`${JSON.stringify(body)}\n`, {
  status,
  headers: { "content-type": "application/json" },
});
const refuse = (status: number, error: string) => answer(status, { error });

/** The body, or how many bytes had arrived when it passed the cap. */
async function readCapped(req: Request, cap: number): Promise<Uint8Array | number> {
  const declared = Number(req.headers.get("content-length"));
  if (declared > cap) return declared;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (req.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > cap) return size;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createAssetUpload(
  store: ArtifactStore,
  uploads: UploadLinks,
  cap: number,
  liveBus: LiveBus,
  buildLimitMs?: number
) {
  // One upload per link at a time, so a link stores one file and holds at most one in memory.
  const receiving = new Set<string>();

  return async (req: Request, token: string, baseUrl: string): Promise<Response> => {
    const push = uploads.find(token);
    if (!push) return refuse(404, "This upload link is unknown, used or expired. Call push_asset again for a new one.");
    if (receiving.has(token)) return refuse(409, "An upload to this link is already in progress.");
    receiving.add(token);
    try {
      const bytes = await readCapped(req, cap);
      if (typeof bytes === "number") {
        return refuse(413, new MediaSizeCapError(bytes, cap, "Nothing was stored.").message);
      }
      const stored = await storeAsset({ store, liveBus, baseUrl, sizeCap: cap, buildLimitMs }, push, bytes);
      // Only a stored file uses the link up, so a refused one can be fixed and sent again.
      if (!stored.ok) return refuse(422, stored.message);
      uploads.complete(token);
      const { artifact, created } = stored.result;
      return answer(created ? 201 : 200, {
        session_id: push.session_id,
        artifact_id: artifact.artifact_id,
        created,
        deep_link: stored.deep_link,
      });
    } catch (err) {
      console.error(err);
      return refuse(500, "The upload failed and nothing was stored. Send it to the same link again.");
    } finally {
      receiving.delete(token);
    }
  };
}
