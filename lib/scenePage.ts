/**
 * The Scene page (spec #132): the one place a scene runs, for viewers and for
 * renderers. It is served with SCENE_PAGE_CSP, which gives it no origin, and
 * SCENE_CONNECTION_ALLOWLIST. In browsers without Connection-Allowlist, CSP
 * alone still lets a scene reach outside hosts (ADR-0014). The messages it
 * speaks are documented in scenePageRuntime.js.
 */
import runtime from "./scenePageRuntime.js" with { type: "text" };
import { SCENE_LIB_PREFIX } from "./routePaths";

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
