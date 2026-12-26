import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "../test/dom";
import { SceneViewer } from "./SceneViewer";
import type { Artifact } from "./previewApi";
import type { ArtifactEvent } from "../../lib/liveBus";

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

const button = (name: string) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name) as HTMLButtonElement | undefined;
const slider = () => host.querySelector('input[type="range"]') as HTMLInputElement | null;
const orbit = () => host.querySelector(".aur-scene__orbit") as HTMLElement;
const sent = (type: string) => (posted as { type: string }[]).filter((m) => m.type === type) as any[];
const view = { position: [0, 0, 10], target: [0, 0, 0], up: [0, 1, 0], screenUp: [0, 1, 0], zoom: 1, orthographic: false };

async function click(name: string) {
  await act(async () => button(name)!.click());
}

async function emit(target: Element, type: string, init: object) {
  const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, init);
  await act(async () => void target.dispatchEvent(event as unknown as Event));
  return event as unknown as Event;
}

// Invoked through React's props, as SearchBox.test.tsx explains.
async function scrub(t: number) {
  const input = slider()!;
  const key = Object.keys(input).find((k) => k.startsWith("__reactProps$"))!;
  const props = (input as unknown as Record<string, { onChange(e: unknown): void }>)[key]!;
  await act(async () => props.onChange({ target: { value: String(t) } }));
}

async function drag(dx: number, dy: number) {
  await emit(orbit(), "pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
  await emit(orbit(), "pointermove", { buttons: 1, pointerId: 1, clientX: 100 + dx, clientY: 100 + dy });
  await emit(orbit(), "pointerup", { pointerId: 1 });
}

async function animated(duration = 10) {
  await mount();
  await fromPage({ type: "ready", duration });
  await tick(0);
  await fromPage({ type: "drawn", t: 0, view });
}

async function still() {
  await mount();
  await fromPage({ type: "ready", duration: null });
  await fromPage({ type: "drawn", t: 0, view });
}

describe("SceneViewer timeline", () => {
  test("a static scene has none", async () => {
    await still();
    expect(slider()).toBeNull();
    expect(button("Play")).toBeUndefined();
    expect(button("Pause")).toBeUndefined();
    expect(button("Replay")).toBeUndefined();
  });

  test("an animated scene has one, following playback", async () => {
    await animated();
    expect(slider()!.max).toBe("10");
    expect(button("Pause")).toBeDefined();
    await tick(2500);
    expect(slider()!.value).toBe("2.5");
    expect(host.textContent).toContain("2.50 / 10.00 s");
  });

  test("pause stops the clock and play resumes from the same time", async () => {
    await animated();
    await tick(1000);
    await fromPage({ type: "drawn", t: 1, view });
    await click("Pause");
    await tick(5000);
    expect(sent("time").map((m) => m.t)).toEqual([0, 1]);
    await click("Play");
    await tick(9000);
    await tick(9500);
    expect(sent("time").map((m) => m.t)).toEqual([0, 1, 1]);
  });

  test("scrubbing pauses and shows the chosen time, in any order", async () => {
    await animated();
    for (const t of [7, 2, 7]) await scrub(t);
    await tick(100);
    expect(sent("time").map((m) => m.t)).toEqual([0, 7, 2, 7]);
    expect(button("Play")).toBeDefined();
  });

  test("replay restarts from zero and plays", async () => {
    await animated();
    await scrub(7);
    await click("Replay");
    expect(sent("time").at(-1).t).toBe(0);
    await fromPage({ type: "drawn", t: 0, view });
    await tick(100);
    await fromPage({ type: "drawn", t: 0, view });
    await tick(600);
    expect(sent("time").at(-1).t).toBe(0.5);
    expect(button("Pause")).toBeDefined();
  });

  test("goes away when the scene fails", async () => {
    await animated();
    await fromPage({ type: "error", message: "boom" });
    expect(slider()).toBeNull();
    expect(orbit()).toBeNull();
  });
});

describe("SceneViewer camera", () => {
  test("Reset view appears only once the viewer takes the camera, and returns it to the scene", async () => {
    await still();
    expect(button("Reset view")).toBeUndefined();
    await emit(orbit(), "pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    await emit(orbit(), "pointerup", { pointerId: 1 });
    expect(button("Reset view")).toBeUndefined();
    expect(sent("camera")).toEqual([]);

    await drag(50, 0);
    const camera = sent("camera").at(-1).camera;
    expect(camera.target).toEqual([0, 0, 0]);
    expect(camera.position[0]).toBeLessThan(0);
    expect(Math.hypot(...(camera.position as [number, number, number]))).toBeCloseTo(10);
    expect(camera.zoom).toBeUndefined();

    await click("Reset view");
    expect(sent("camera").at(-1).camera).toBeNull();
    expect(button("Reset view")).toBeUndefined();
  });

  test("dragging does not stop the animation, and the viewer keeps their camera as the scene moves its own", async () => {
    await animated();
    await drag(50, 0);
    const mine = sent("camera").at(-1).camera.position;
    await tick(1000);
    expect(sent("time").at(-1).t).toBe(1);
    await fromPage({ type: "drawn", t: 1, view: { ...view, position: [10, 0, 0] } });
    await drag(0, 0.001);
    sent("camera").at(-1).camera.position.forEach((v: number, i: number) => expect(v).toBeCloseTo(mine[i], 2));
  });

  test("the wheel zooms without scrolling the page", async () => {
    await still();
    const event = await emit(orbit(), "wheel", { deltaY: -200, deltaMode: 0 });
    expect(event.defaultPrevented).toBe(true);
    expect(sent("camera").at(-1).camera.position[2]).toBeLessThan(10);
  });

  test("orbits and zooms from the keyboard", async () => {
    await still();
    expect(orbit().getAttribute("tabindex")).toBe("0");
    await emit(orbit(), "keydown", { key: "ArrowUp" });
    expect(sent("camera").at(-1).camera.position[1]).toBeGreaterThan(0);
    await click("Reset view");
    await emit(orbit(), "keydown", { key: "+" });
    expect(sent("camera").at(-1).camera.position[2]).toBeLessThan(10);
  });

  test("zooms an orthographic camera by its zoom factor", async () => {
    await mount();
    await fromPage({ type: "ready", duration: null });
    await fromPage({ type: "drawn", t: 0, view: { ...view, orthographic: true } });
    await emit(orbit(), "keydown", { key: "+" });
    expect(sent("camera").at(-1).camera.zoom).toBeGreaterThan(1);
  });
});

describe("SceneViewer and a scene that lies", () => {
  test("ignores a malformed view, keeping the last good one", async () => {
    await still();
    for (const bad of [{}, { ...view, position: [NaN, 0, 0] }, null]) {
      await fromPage({ type: "drawn", t: 0, view: bad });
    }
    await drag(50, 0);
    const { position } = sent("camera").at(-1).camera;
    expect(Math.hypot(...(position as [number, number, number]))).toBeCloseTo(10);
  });

  test("does not take the camera when it has no good view", async () => {
    await mount();
    await fromPage({ type: "ready", duration: null });
    await fromPage({ type: "drawn", t: 0, view: {} });
    await drag(50, 0);
    expect(sent("camera")).toEqual([]);
    expect(button("Reset view")).toBeUndefined();
  });

  for (const duration of [NaN, -1, 0, Infinity, "10", undefined]) {
    test(`ignores ready with a duration of ${String(duration)}`, async () => {
      await mount();
      await fromPage({ type: "ready", duration });
      expect(slider()).toBeNull();
      expect(posted).toEqual([]);
      expect(host.textContent).toContain("Loading scene");
    });
  }

  test("survives an error message that is not a string", async () => {
    await mount();
    await fromPage({ type: "error", message: { toString: null, valueOf: null } });
    expect(host.textContent).toContain("Unknown error");
  });
});

describe("SceneViewer with assets", () => {
  test("reloads the scene when an asset it uses is replaced or deleted, and only then", async () => {
    const listeners = new Set<(event: ArtifactEvent) => void>();
    const events = (listener: (event: ArtifactEvent) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    const uses = { ...artifact, assets: { ship: "m1" } };
    await act(async () => root.render(<SceneViewer artifact={uses} events={events} />));
    const emit = (event: ArtifactEvent) => act(async () => listeners.forEach((listener) => listener(event)));

    let loaded = frame();
    await emit({ event: "updated", session_id: "s1", artifact_id: "other" });
    await emit({ event: "updated", session_id: "s2", artifact_id: "m1" });
    expect(frame()).toBe(loaded);
    for (const event of [
      { event: "updated" },
      { event: "updated", deleted: true },
      { event: "pushed" },
    ] as const) {
      await emit({ ...event, session_id: "s1", artifact_id: "m1" });
      expect(frame()).not.toBe(loaded);
      loaded = frame();
    }
  });
});
