/**
 * Canonical page routes (spec #67 D5, ADR-0007). The `/s/` prefix is a
 * reserved namespace shared by the SPA path parser and the MCP deep-link
 * builder — this module is its single source of truth, so the literal never
 * appears anywhere else.
 */
export const SESSION_ROUTE_PREFIX = "/s";

/** Feed namespace (spec #98 M1, ADR-0011): `/feed`, `/feed/<sid>`, `/feed/<sid>/<aid>`. Browser-only; MCP deep links stay on `/s/`. */
export const FEED_ROUTE_PREFIX = "/feed";

/** Where a file is sent to an upload link (spec #149, D2): `/upload/<token>`. */
export const UPLOAD_PREFIX = "/upload";

/** Session page path: `/s/<sid>`. */
export function sessionPath(sessionId: string): string {
  return `${SESSION_ROUTE_PREFIX}/${encodeURIComponent(sessionId)}`;
}

/** Artifact page path: `/s/<sid>/<aid>`, where an artifact id exists. */
export function artifactPath(sessionId: string, artifactId: string): string {
  return `${sessionPath(sessionId)}/${encodeURIComponent(artifactId)}`;
}

/** Feed page path: `/feed`, `/feed/<sid>`, or `/feed/<sid>/<aid>` (an artifact id needs a session id). */
export function feedPath(sessionId?: string, artifactId?: string): string {
  if (sessionId === undefined) return FEED_ROUTE_PREFIX;
  const base = `${FEED_ROUTE_PREFIX}/${encodeURIComponent(sessionId)}`;
  return artifactId === undefined ? base : `${base}/${encodeURIComponent(artifactId)}`;
}

/** Scene files (ADR-0014): the sandboxed page, the Three.js library and each scene's source. */
export const SCENE_PAGE_PATH = "/scene/page";
export const SCENE_LIB_PREFIX = "/scene/lib/";
export const SCENE_MODULE_PREFIX = "/scene/modules";
/** The files a scene declares. The scene page may connect to this path and to blob: only. */
export const SCENE_ASSET_PREFIX = "/scene/assets";
/** The scene page's test that redirects are blocked: a script, and a redirect to it. */
export const SCENE_PROBE_TARGET_PATH = "/scene/probe/target";
export const SCENE_PROBE_REDIRECT_PATH = "/scene/probe/redirect";

/** A scene's source as a module; `version` changes the URL when the scene is replaced. */
export function sceneModulePath(sessionId: string, artifactId: string, version: string): string {
  return `${SCENE_MODULE_PREFIX}/${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}?v=${encodeURIComponent(version)}`;
}

/** An asset's file for the scene page; `version` changes the URL when the asset is replaced. Served only with a token. */
export function sceneAssetPath(sessionId: string, artifactId: string, version: string): string {
  return `${SCENE_ASSET_PREFIX}/${encodeURIComponent(sessionId)}/${encodeURIComponent(artifactId)}?v=${encodeURIComponent(version)}`;
}

/** The scene page loading one module. */
export function scenePagePath(modulePath: string): string {
  return `${SCENE_PAGE_PATH}?module=${encodeURIComponent(modulePath)}`;
}
