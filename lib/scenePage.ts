/**
 * The Scene page (spec #132): the one place a scene runs, for viewers and for
 * renderers. It is served with SCENE_PAGE_CSP, which gives it no origin and no
 * network beyond loading scripts from aurora (ADR-0014). The messages it
 * speaks are documented in scenePageRuntime.js.
 */
import runtime from "./scenePageRuntime.js" with { type: "text" };
import { SCENE_LIB_PREFIX } from "./routePaths";

/** Never add `allow-same-origin`: it would give scene code aurora's API. */
export const SCENE_PAGE_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; img-src data: blob:; style-src 'unsafe-inline'";

export const SCENE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>aurora scene</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; } canvas { display: block; }</style>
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
