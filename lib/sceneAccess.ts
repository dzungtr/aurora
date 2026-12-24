/**
 * Who may read what a browser asks for (ADR-0014). Scene source is served to
 * an origin-less page, so CORS cannot tell aurora's scene page from any other
 * sandboxed frame: the module request must carry a token that only the scene
 * page's HTML holds, which other origins cannot read.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The page imports its module as soon as Three.js has loaded. */
export const SCENE_TOKEN_TTL_MS = 60_000;

const secret = randomBytes(32);

const sign = (modulePath: string, expires: string) =>
  createHmac("sha256", secret).update(`${expires}\n${modulePath}`).digest("base64url");

export function mintSceneToken(modulePath: string, now = Date.now()): string {
  const expires = String(now + SCENE_TOKEN_TTL_MS);
  return `${expires}.${sign(modulePath, expires)}`;
}

export function verifySceneToken(modulePath: string, token: string | null, now = Date.now()): boolean {
  const [expires = "", mac = ""] = token?.split(".") ?? [];
  const given = Buffer.from(mac);
  const expected = Buffer.from(sign(modulePath, expires));
  return given.length === expected.length && timingSafeEqual(given, expected) && now <= Number(expires);
}

/**
 * May a WebSocket upgrade with this Origin header proceed? Browsers always send
 * it; other clients may not. Allowed: aurora as the request addressed it, or
 * the configured public URL.
 */
export function isAllowedOrigin(origin: string | null, host: string | null, publicUrl?: string): boolean {
  if (origin === null) return true;
  try {
    const url = new URL(origin);
    return url.host === host || (publicUrl !== undefined && url.origin === new URL(publicUrl).origin);
  } catch {
    return false;
  }
}
