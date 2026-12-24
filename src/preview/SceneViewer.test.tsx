import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "../test/dom";
import { SceneViewer } from "./SceneViewer";
import type { Artifact } from "./previewApi";

const artifact = {
  session_id: "s1",
  artifact_id: "a1",
  type: "scene",
  title: "Orbit",
  content: "",
  seq: 1,
  created_at: "t0",
  updated_at: "t1",
} as Artifact;

let dom: ReturnType<typeof installDom>;
let root: Root;
let host: HTMLElement;
let frames: FrameRequestCallback[];
let posted: unknown[];
const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };

beforeEach(() => {
  dom = installDom();
  frames = [];
  posted = [];
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  globalThis.cancelAnimationFrame = () => {
    frames = [];
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.restore();
  globalThis.requestAnimationFrame = saved.raf;
  globalThis.cancelAnimationFrame = saved.caf;
});

const frame = () => host.querySelector("iframe")!;

async function mount(a: Artifact = artifact) {
  await act(async () => root.render(<SceneViewer artifact={a} />));
  const window_ = { postMessage: (m: unknown) => posted.push(m) };
  Object.defineProperty(frame(), "contentWindow", { value: window_, configurable: true });
}

/** Deliver a message as the scene page would. */
async function fromPage(data: object, source: unknown = frame().contentWindow) {
  const event = new dom.window.Event("message");
  Object.assign(event, { data: { aurora: "scene", ...data }, source });
  await act(async () => void window.dispatchEvent(event as unknown as Event));
}

async function tick(now: number) {
  const due = frames.splice(0);
  await act(async () => due.forEach((cb) => cb(now)));
}

const times = () => posted.map((m) => (m as { t: number }).t);

describe("SceneViewer", () => {
  test("loads the scene page in a frame sandboxed without same-origin, versioned by updated_at", async () => {
    await mount();
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame().getAttribute("src")).toBe(
      "/scene/page?module=" + encodeURIComponent("/scene/modules/s1/a1?v=t1")
    );
    await act(async () => root.render(<SceneViewer artifact={{ ...artifact, updated_at: "t2" }} />));
    expect(frame().getAttribute("src")).toContain(encodeURIComponent("?v=t2"));
  });

  test("draws a static scene once at t = 0", async () => {
    await mount();
    await fromPage({ type: "ready", duration: null });
    await fromPage({ type: "drawn", t: 0 });
    await tick(0);
    await tick(16);
    expect(posted).toEqual([{ aurora: "scene", type: "time", t: 0 }]);
  });

  test("plays an animated scene from the start and loops, one frame at a time", async () => {
    await mount();
    await fromPage({ type: "ready", duration: 2 });
    await tick(1000);
    await tick(1500); // the page has not drawn yet: nothing is queued behind it
    expect(times()).toEqual([0]);
    await fromPage({ type: "drawn", t: 0 });
    await tick(1500);
    await fromPage({ type: "drawn", t: 0.5 });
    await tick(3500);
    expect(times()).toEqual([0, 0.5, 0.5]);
  });

  test("shows the page's error and stops the clock", async () => {
    await mount();
    await fromPage({ type: "ready", duration: 10 });
    await tick(0);
    await fromPage({ type: "error", message: "boom", t: 4.02 });
    expect(host.textContent).toContain("boom");
    expect(host.textContent).toContain("t = 4.02 s");
    await tick(16);
    expect(times()).toEqual([0]);
  });

  test("explains why a scene does not run in this browser", async () => {
    await mount();
    await fromPage({ type: "unsupported" });
    expect(host.textContent).toContain("Chrome or Edge 152");
    expect(host.textContent).not.toContain("Loading scene");
    await tick(0);
    expect(posted).toEqual([]);
  });

  test("ignores messages from any window but its own frame", async () => {
    await mount();
    await fromPage({ type: "error", message: "forged" }, {});
    expect(host.textContent).not.toContain("forged");
  });

  test("a new version of the scene clears the old error", async () => {
    await mount();
    await fromPage({ type: "error", message: "boom" });
    await act(async () => root.render(<SceneViewer artifact={{ ...artifact, updated_at: "t2" }} />));
    expect(host.textContent).not.toContain("boom");
  });
});
