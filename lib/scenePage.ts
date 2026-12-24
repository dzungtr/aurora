/**
 * The Scene page (spec #132): the one place a scene runs, for viewers and for
 * renderers. It is served with SCENE_PAGE_HEADERS, which give it no origin and,
 * in Chromium 152 and later, no network beyond aurora (ADR-0014). The page
 * loads no scene code unless that block is in force, so whoever serves it must
 * also answer sceneProbeResponse. Its messages are documented in
 * scenePageRuntime.js.
 */
import runtime from "./scenePageRuntime.js" with { type: "text" };
import { SCENE_LIB_PREFIX, SCENE_PROBE_REDIRECT_PATH, SCENE_PROBE_TARGET_PATH } from "./routePaths";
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

/** `token` is what the module request must carry when aurora serves the module (sceneAccess.ts). */
export const SCENE_PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": SCENE_PAGE_CSP,
  "connection-allowlist": SCENE_CONNECTION_ALLOWLIST,
  "cache-control": "no-store",
};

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

export function scenePageHtml(token?: string): string {
  const meta = token === undefined ? "" : `<meta name="aurora-scene-token" content="${token}">\n`;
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
