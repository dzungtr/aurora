/**
 * The Scene page (spec #132): the one place a scene runs, for viewers and for
 * renderers. It is served with scenePageHeaders, which give it no origin and,
 * in Chromium 152 and later, no network beyond aurora (ADR-0014). The page
 * loads no scene code unless that block is in force, so whoever serves it must
 * also answer sceneProbeResponse. Its messages are documented in
 * scenePageRuntime.js.
 */
import runtime from "./scenePageRuntime.js" with { type: "text" };
import { SCENE_ASSET_PREFIX, SCENE_LIB_PREFIX, SCENE_PROBE_REDIRECT_PATH, SCENE_PROBE_TARGET_PATH } from "./routePaths";
import { SCENE_UNSUPPORTED_MESSAGE } from "./sceneBrowser";

/** Never add `allow-same-origin`: it would give scene code aurora's API. */
export const SCENE_PAGE_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; img-src data: blob:; style-src 'unsafe-inline'";

/**
 * CSP does not govern WebRTC or resource hints; this does, in Chromium 152 and
 * later only. It applies per response, so every document a scene frame can
 * reach that might hold a scene's markup or script needs it.
 */
export const SCENE_CONNECTION_ALLOWLIST = "(response-origin);webrtc=block";

/** A host and optional port that can be written into a policy: nothing that could add a source or a directive. */
const POLICY_HOST = /^([A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/;

/** `origin` for a request's Host header, or null when the header is not a plain host. */
export function sceneOrigin(protocol: string, host: string | null): string | null {
  return host !== null && POLICY_HOST.test(host) ? `${protocol}//${host}` : null;
}

/**
 * The page's headers. Its scripts may connect to blob: and to the scene-asset
 * path of the origins it can be reached at, and to nothing else (spec #149, D8).
 * `origins` come from `sceneOrigin` or from configuration, never unchecked.
 */
export function scenePageHeaders(origins: string[]): Record<string, string> {
  const sources = ["blob:", ...new Set(origins.map((origin) => `${origin}${SCENE_ASSET_PREFIX}/`))];
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `${SCENE_PAGE_CSP}; connect-src ${sources.join(" ")}`,
    "connection-allowlist": SCENE_CONNECTION_ALLOWLIST,
    "cache-control": "no-store",
  };
}

/**
 * The headers of a scene asset's response, or of the 404 for a gone one. A
 * scene can navigate to an asset, and an SVG runs script, so it is sandboxed
 * and kept off the network. CORS lets the origin-less scene page read it.
 */
export function sceneAssetHeaders(mime?: string): Record<string, string> {
  return {
    ...(mime === undefined ? {} : { "content-type": mime }),
    "access-control-allow-origin": "null",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "connection-allowlist": SCENE_CONNECTION_ALLOWLIST,
  };
}

const escapeAttribute = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** The two URLs the page probes the block with, or null for any other path. */
export function sceneProbeResponse(pathname: string): Response | null {
  const headers = { "cache-control": "no-store" };
  if (pathname === SCENE_PROBE_TARGET_PATH) {
    return new Response("", { headers: { ...headers, "content-type": "text/javascript; charset=utf-8" } });
  }
  if (pathname !== SCENE_PROBE_REDIRECT_PATH) return null;
  return new Response(null, { status: 302, headers: { ...headers, location: SCENE_PROBE_TARGET_PATH } });
}

/** What an unsupported browser gets instead of the page: no scene, only the reason. */
export const SCENE_REFUSAL_HTML = `<!doctype html>
<meta charset="UTF-8">
<title>aurora scene</title>
<p>${SCENE_UNSUPPORTED_MESSAGE}</p>
<script>window.parent.postMessage({ aurora: "scene", type: "unsupported" }, "*");</script>
`;

/**
 * `token` is what the module request must carry when aurora serves the module
 * (sceneAccess.ts). `assets` is how the page is told what to load before the
 * scene runs: each name's URL, carrying its own token (spec #149, H2).
 */
export function scenePageHtml(token?: string, assets?: Record<string, string>): string {
  const meta =
    (token === undefined ? "" : `<meta name="aurora-scene-token" content="${token}">\n`) +
    (assets === undefined
      ? ""
      : `<meta name="aurora-scene-assets" content="${escapeAttribute(JSON.stringify(assets))}">\n`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>aurora scene</title>
${meta}<style>html, body { margin: 0; height: 100%; overflow: hidden; } canvas { display: block; }</style>
<script type="importmap">
{ "imports": { "three": "${SCENE_LIB_PREFIX}three.module.js", "three/addons/": "${SCENE_LIB_PREFIX}addons/" } }
</script>
</head>
<body>
<script type="module">
${runtime}
</script>
</body>
</html>
`;
}
