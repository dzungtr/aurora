# Scenes are agent-written Three.js modules, run in a sandbox on aurora's clock

A **Scene** artifact stores Three.js code written by the agent. It is the one exception to ADR-0003's rule that agents never push rendering code, because models are well trained on Three.js and a declarative format would give that up. The agent owns everything inside the canvas, including colour and lighting; aurora owns the page, renderer, clock, frame and controls. A scene is a module whose default export returns `{ scene, camera, update?(t), render?() }`, and `update(t)` computes the scene from `t` alone so that any moment can be shown directly.

Scene code runs only in a sandboxed page with no origin and no network access beyond aurora's scene files, and therefore only in Chromium 152 or later: viewers need Chrome or Edge 152+, and the rendering browser must be Chromium 152+. It may import `three` and `three/addons/*`, at one exactly pinned version served by aurora. It may also load the assets it declares (ADR-0015), which the page fetches and hands to the scene as `blob:` URLs. The page may connect to `blob:` and aurora's scene-asset path only, and each asset request carries a token.

Aurora supplies one scene of its own: the viewer that opens a model asset. It runs under the same sandbox.

`push_scene` checks syntax and stores the source. `render_scene` gives the agent stills and runtime errors of a scene or a model from a headless browser, and is registered only when `AURORA_BROWSER_URL` is set. Aurora passes the scene files to that browser over the browser connection itself. Stills are returned to the agent and never stored.

Evidence (2026-12-24, Chrome 160 with software WebGL, 2 CPUs): three 768×432 stills took 0.6–0.7 s for a simple scene and 2.1 s for 3,000 boxes with shadows and bloom, with the browser on a network without internet access. A scene stuck in an endless loop was stopped, and the next render worked.

## Browser requirement

Content Security Policy does not govern WebRTC, resource hints or all navigation traffic, so a sandbox and CSP alone let a scene reach outside hosts (2026-12-24, Chrome 159). The `Connection-Allowlist` response header closes this; Chrome and Edge enforce it from 152, Firefox and Safari do not implement it. Aurora therefore fails closed: ruled by the human on 2026-12-25.

- The server gives a scene page token and scene source only to Chrome or Edge 152+, judged by the request's client hints, or its user agent where the browser sends none.
- The scene page imports no scene code until it has seen a redirect blocked, which the header does and CSP does not. This catches a false user agent, a stripped header or a disabled feature.
- Other browsers are told why the scene is not shown.

## Considered Options

- **A declarative scene format** — rejected: it cannot express procedural scenes and loses the models' Three.js training.
- **A `.glb` model viewer instead of code-written scenes** — rejected: it shows static models only. The built-in viewer sits beside scenes and does not replace them.
- **Letting the page connect to aurora's whole origin** — rejected: scene code could then send requests to the API. With the asset path alone, a GET and a no-CORS POST to the API were both blocked (2026-12-26, Chrome 160).
- **Compressed models (Draco, Meshopt, KTX2)** — rejected: their decoders need WebAssembly, which the page's policy does not allow.
- **A whole HTML page per scene** — rejected: the page owns its own animation loop, so aurora cannot pause, scrub or render a chosen moment.
- **Bundling or launching Chrome from aurora** — rejected: it adds hundreds of MB and runs scene code beside the server.
- **Letting the browser fetch scene files from aurora over HTTP** — rejected: it needs a second address setting and a network route back to aurora.
- **`playwright-core`** — rejected: 1.66.1 timed out connecting to Chrome from Bun 1.3.13 (2026-12-24). `puppeteer-core` 26.3.0 worked on Bun 1.3.13 and 1.5.0.
- **Reporting the viewer's browser errors to the agent** — rejected: `read_artifact` returns code only, and `render_scene` covers the need.

## Consequences

- People using Firefox, Safari, any iOS browser or an older Chrome cannot view scenes; every other artifact type is unaffected.
- Whatever serves the scene page must send its headers and answer its two probe URLs, or the page loads nothing.
- Never add `allow-same-origin` to the sandbox: it would give scene code aurora's API, which can delete artifacts.
- The push-time import check is guidance for agents. It misses computed `import(url)` calls, so the sandbox's network block is the real boundary.
- Upgrading Three.js can break stored scenes, so it is a deliberate change.
- Chrome refuses debugging requests addressed to a container hostname; aurora resolves the hostname to an IP address before connecting.
- Chrome's debugging port has no authentication. It stays on a private network and is never published.
- Without a configured browser, agents have no visual check, and `push_scene` says that the scene has not been rendered.

## Amendments

_Pointers only — current decision above. Fallback `git log -p` on this file._

| Date | PR | Change |
|---|---|---|
| 2026-12-26 | #156 | Scenes load declared assets, and aurora supplies a model viewer (ADR-0015). |
