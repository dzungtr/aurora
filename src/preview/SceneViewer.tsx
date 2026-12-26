// Scene artifact viewer (ADR-0014): the scene runs in the sandboxed scene page
// and this component drives its clock and the viewer's camera. An animated
// scene loops from the start; a static one is drawn once. Message protocol:
// lib/scenePageRuntime.js.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { sceneModulePath, scenePagePath } from "../../lib/routePaths";
import { SCENE_UNSUPPORTED_MESSAGE } from "../../lib/sceneBrowser";
import type { Artifact } from "./previewApi";
import { onArtifactEvent } from "./liveSocket";
import { orbit, readSceneView, zoom, type SceneView } from "./sceneOrbit";

interface SceneError {
  message: string;
  t?: number;
}

/** Radians per arrow key press. */
const KEY_TURN = Math.PI / 24;
const KEY_ZOOM = 0.9;

export function SceneViewer({ artifact, events = onArtifactEvent }: { artifact: Artifact; events?: typeof onArtifactEvent }) {
  const src = scenePagePath(sceneModulePath(artifact.session_id, artifact.artifact_id, artifact.updated_at));
  const reloads = useAssetChanges(artifact, events);
  // Keyed by URL: a re-pushed scene gets a fresh page, clock, camera and error state.
  return <SceneFrame key={`${src}#${reloads}`} src={src} title={artifact.title} />;
}

/** How often an asset of this scene has been replaced or deleted since it was opened (spec #149, D4). */
function useAssetChanges({ session_id, assets }: Artifact, events: typeof onArtifactEvent): number {
  const [changes, setChanges] = useState(0);
  const used = Object.values(assets ?? {}).join("\n");
  useEffect(() => {
    if (!used) return;
    const ids = used.split("\n");
    const stop = events((event) => {
      if (event.session_id === session_id && ids.includes(event.artifact_id)) setChanges((n) => n + 1);
    });
    return () => void stop();
  }, [session_id, used, events]);
  return changes;
}

function SceneFrame({ src, title }: { src: string; title: string }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  /** Seconds, or null for a static scene; undefined until the scene is ready. */
  const [duration, setDuration] = useState<number | null>();
  const [error, setError] = useState<SceneError | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [time, setTime] = useState(0);
  const [taken, setTaken] = useState(false);
  const clock = useRef(0); // the playhead, ahead of `time` between renders
  const waiting = useRef(false); // one frame in flight, so a slow scene never builds a backlog
  const sceneView = useRef<SceneView | null>(null);
  const viewerView = useRef<SceneView | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);

  const post = (message: object) => {
    // "*": the sandboxed page has no origin to name.
    frameRef.current?.contentWindow?.postMessage({ aurora: "scene", ...message }, "*");
  };

  const show = (t: number) => {
    waiting.current = true;
    post({ type: "time", t });
  };

  const seek = (t: number) => {
    clock.current = t;
    setTime(t);
    show(t);
  };

  // Layout effect: listening before the page can post its first message.
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== frameRef.current?.contentWindow || message?.aurora !== "scene") return;
      if (message.type === "drawn") {
        waiting.current = false;
        sceneView.current = readSceneView(message.view) ?? sceneView.current;
      } else if (message.type === "unsupported") setUnsupported(true);
      else if (message.type === "error") {
        const text = typeof message.message === "string" ? message.message : "Unknown error";
        setError({ message: text, t: typeof message.t === "number" ? message.t : undefined });
      } else if (message.type === "ready") {
        const seconds: unknown = message.duration;
        if (seconds !== null && !(typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0)) return;
        setDuration(seconds);
        if (seconds === null) show(0);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const animated = typeof duration === "number" && !error && !unsupported;

  useEffect(() => {
    if (!animated || !playing) return;
    let last: number | null = null;
    const tick = (now: number) => {
      if (last !== null) clock.current = (clock.current + (now - last) / 1000) % duration;
      last = now;
      if (!waiting.current) {
        show(clock.current);
        setTime(clock.current);
      }
      raf = requestAnimationFrame(tick);
    };
    let raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [animated, playing, duration]);

  const live = duration !== undefined && !error && !unsupported;

  // From the viewer's camera if they have it, else from where the scene's is now.
  const move = (change: (view: SceneView) => SceneView) => {
    const from = viewerView.current ?? sceneView.current;
    if (!from) return;
    const next = change(from);
    viewerView.current = next;
    setTaken(true);
    const { position, target, screenUp: up } = next;
    post({ type: "camera", camera: { position, target, up, ...(next.orthographic ? { zoom: next.zoom } : {}) } });
  };

  const reset = () => {
    viewerView.current = null;
    setTaken(false);
    post({ type: "camera", camera: null });
  };

  const orbitRef = useRef<HTMLDivElement>(null);
  // Added by hand: React's wheel listeners are passive and cannot stop the page scrolling.
  useEffect(() => {
    const layer = orbitRef.current;
    if (!layer) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
      move((view) => zoom(view, Math.exp(pixels * 0.001)));
    };
    layer.addEventListener("wheel", onWheel, { passive: false });
    return () => layer.removeEventListener("wheel", onWheel);
  }, [live]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    const dx = from ? event.clientX - from.x : 0;
    const dy = from ? event.clientY - from.y : 0;
    if (!dx && !dy) return;
    drag.current = { x: event.clientX, y: event.clientY };
    // A drag across the scene's height is one full turn.
    const radians = (2 * Math.PI) / (event.currentTarget.clientHeight || 400);
    move((view) => orbit(view, -dx * radians, -dy * radians));
  };

  const endDrag = () => {
    drag.current = null;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const changes: Record<string, (view: SceneView) => SceneView> = {
      ArrowLeft: (view) => orbit(view, -KEY_TURN, 0),
      ArrowRight: (view) => orbit(view, KEY_TURN, 0),
      ArrowUp: (view) => orbit(view, 0, -KEY_TURN),
      ArrowDown: (view) => orbit(view, 0, KEY_TURN),
      "+": (view) => zoom(view, KEY_ZOOM),
      "=": (view) => zoom(view, KEY_ZOOM),
      "-": (view) => zoom(view, 1 / KEY_ZOOM),
    };
    const change = changes[event.key];
    // Leave the browser its own shortcuts, such as Ctrl/Cmd with + and -.
    if (!change || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    move(change);
  };

  return (
    <div className="aur-scene">
      <iframe
        ref={frameRef}
        className="aur-scene__frame"
        title={title}
        src={src}
        sandbox="allow-scripts"
        tabIndex={-1}
      />
      {/* Over the frame, whose pointer events never reach this page. */}
      {live && (
        <div
          ref={orbitRef}
          className="aur-scene__orbit"
          tabIndex={0}
          role="application"
          aria-label="Scene camera: drag or arrow keys to orbit, scroll or plus and minus to zoom"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onKeyDown}
        />
      )}
      {live && taken && (
        <button type="button" className="aur-scene__button aur-scene__reset" onClick={reset}>
          Reset view
        </button>
      )}
      {unsupported ? (
        <p className="aur-scene__status aur-preview__error" role="alert">
          {SCENE_UNSUPPORTED_MESSAGE}
        </p>
      ) : error ? (
        <p className="aur-scene__status aur-preview__error" role="alert">
          Scene error{error.t === undefined ? "" : ` at t = ${error.t.toFixed(2)} s`}: {error.message}
        </p>
      ) : (
        duration === undefined && <p className="aur-scene__status">Loading scene…</p>
      )}
      {animated && (
        <div className="aur-scene__timeline">
          <button type="button" className="aur-scene__button" onClick={() => setPlaying(!playing)}>
            {playing ? "Pause" : "Play"}
          </button>
          <button
            type="button"
            className="aur-scene__button"
            onClick={() => {
              seek(0);
              setPlaying(true);
            }}
          >
            Replay
          </button>
          <input
            type="range"
            className="aur-scene__scrub"
            aria-label="Scene time"
            aria-valuetext={`${time.toFixed(2)} of ${duration.toFixed(2)} seconds`}
            min={0}
            max={duration}
            step={0.01}
            value={time}
            onChange={(event) => {
              setPlaying(false);
              seek(Number(event.target.value));
            }}
          />
          <span className="aur-scene__time">
            {time.toFixed(2)} / {duration.toFixed(2)} s
          </span>
        </div>
      )}
    </div>
  );
}
