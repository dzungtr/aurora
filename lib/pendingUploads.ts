/**
 * Upload links waiting for their file (spec #149, D2). They live in memory, so a
 * restart drops them. Only push details are held, never file contents.
 */
import { randomBytes } from "node:crypto";
import type { PushAssetInput } from "./artifactStore";
import type { PushFormat } from "./assetPush";

export const UPLOAD_TTL_MS = 10 * 60_000;
export const MAX_PENDING_UPLOADS = 20;

/** A push_asset call without its file. */
export type PendingPush = Omit<PushAssetInput, "bytes" | "format" | "sculta"> & { format: PushFormat };

/** What the MCP surface and the upload route use. */
export type UploadLinks = Pick<PendingUploads, "create" | "find" | "complete">;

export class PendingUploads {
  private readonly waiting = new Map<string, { push: PendingPush; expiresAt: number }>();
  private readonly now: () => number;
  private readonly limit: number;

  constructor(options: { now?: () => number; limit?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.limit = options.limit ?? MAX_PENDING_UPLOADS;
  }

  /** Precondition: the push details are already valid. */
  create(push: PendingPush): { token: string; expiresAt: number } {
    for (const token of this.waiting.keys()) this.find(token);
    if (this.waiting.size >= this.limit) {
      throw new Error(
        `${this.limit} upload links are already waiting, which is the most allowed. ` +
          `Upload to one of them, or wait: each expires ${UPLOAD_TTL_MS / 60_000} minutes after it was made.`
      );
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + UPLOAD_TTL_MS;
    this.waiting.set(token, { push, expiresAt });
    return { token, expiresAt };
  }

  find(token: string): PendingPush | null {
    const entry = this.waiting.get(token);
    if (!entry) return null;
    if (this.now() < entry.expiresAt) return entry.push;
    this.waiting.delete(token);
    return null;
  }

  complete(token: string): void {
    this.waiting.delete(token);
  }
}
