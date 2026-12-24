// Scene artifact viewer (ADR-0014): the scene runs in the sandboxed scene page
// and this component drives its clock. An animated scene loops from the start;
// a static one is drawn once. Message protocol: lib/scenePageRuntime.js.

import { useLayoutEffect, useRef, useState } from "react";
import { sceneModulePath, scenePagePath } from "../../lib/routePaths";
import { SCENE_UNSUPPORTED_MESSAGE } from "../../lib/sceneBrowser";
import type { Artifact } from "./previewApi";

interface SceneError {
  message: string;
  t?: number;
}

export function SceneViewer({ artifact }: { artifact: Artifact }) {
  const src = scenePagePath(sceneModulePath(artifact.session_id, artifact.artifact_id, artifact.updated_at));
  // Keyed by URL: a re-pushed scene gets a fresh page, clock and error state.
  return <SceneFrame key={src} src={src} title={artifact.title} />;
}

function SceneFrame({ src, title }: { src: string; title: string }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<SceneError | null>(null);
  const [unsupported, setUnsupported] = useState(false);

  // Layout effect: listening before the page can post its first message.
  useLayoutEffect(() => {
    let raf = 0;
    let start: number | null = null;
    let waiting = false; // one frame in flight, so a slow scene never builds a backlog
    const post = (t: number) => {
      // "*": the sandboxed page has no origin to name.
      frameRef.current?.contentWindow?.postMessage({ aurora: "scene", type: "time", t }, "*");
    };
    const onMessage = (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== frameRef.current?.contentWindow || message?.aurora !== "scene") return;
      if (message.type === "drawn") waiting = false;
      else if (message.type === "unsupported") setUnsupported(true);
      else if (message.type === "error") {
        cancelAnimationFrame(raf);
        setError({ message: String(message.message), t: typeof message.t === "number" ? message.t : undefined });
      } else if (message.type === "ready") {
        setReady(true);
        const duration: number | null = message.duration;
        if (duration === null) return post(0);
        const tick = (now: number) => {
          start ??= now;
          if (!waiting) {
            waiting = true;
            post(((now - start) / 1000) % duration);
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div className="aur-scene">
      <iframe ref={frameRef} className="aur-scene__frame" title={title} src={src} sandbox="allow-scripts" />
      {unsupported ? (
        <p className="aur-scene__status aur-preview__error" role="alert">
          {SCENE_UNSUPPORTED_MESSAGE}
        </p>
      ) : error ? (
        <p className="aur-scene__status aur-preview__error" role="alert">
          Scene error{error.t === undefined ? "" : ` at t = ${error.t.toFixed(2)} s`}: {error.message}
        </p>
      ) : (
        !ready && <p className="aur-scene__status">Loading scene…</p>
      )}
    </div>
  );
}
