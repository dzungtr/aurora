// Browser search box (#123): scope, debounce, dropdown content, navigation.
// Render tests use happy-dom with a stubbed fetch; nothing touches the network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "../test/dom";
import { SearchBox } from "./SearchBox";
import type { SearchResponse } from "./previewApi";

let dom: ReturnType<typeof installDom>;
let root: Root;
let host: HTMLElement;
let calls: string[];
let reply: SearchResponse | (() => Promise<Response>);
const realFetch = globalThis.fetch;

const hit = (over: Partial<SearchResponse["hits"][number]> = {}) => ({
  session_id: "s1",
  session_title: "Alpha session",
  artifact_id: "a1",
  type: "markdown",
  title: "Deploy notes",
  updated_at: "2026-11-25T10:00:00.000Z",
  snippet: "the rollout plan",
  ...over,
});
const keyword = (hits = [hit()]): SearchResponse => ({ mode: "keyword", reason: "embedding endpoint not configured", total: hits.length, hits });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = (ms = 320) => act(async () => { await sleep(ms); });
const input = () => host.querySelector("input") as HTMLInputElement;

// React decides at module load whether `input` events exist (canUseDOM), and
// react-dom is loaded before installDom() runs, so a dispatched "input" event
// never reaches onChange here. Invoke the element's React handler props instead.
function reactProps(el: HTMLElement): unknown {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"))!;
  return (el as unknown as Record<string, unknown>)[key];
}

async function type(value: string) {
  await act(async () => {
    const el = input();
    el.value = value;
    (reactProps(el) as { onChange: (e: unknown) => void }).onChange({ target: el, currentTarget: el });
  });
}

function mount(scope: Parameters<typeof SearchBox>[0]["scope"]) {
  act(() => root.render(<SearchBox scope={scope} />));
}

beforeAll(() => {
  dom = installDom("http://localhost/s");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

beforeEach(() => {
  calls = [];
  reply = keyword();
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url));
    if (typeof reply === "function") return reply();
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  window.history.replaceState({}, "", "/s");
});

afterEach(() => act(() => root.render(null)));

afterAll(() => {
  globalThis.fetch = realFetch;
  act(() => root.unmount());
  dom.restore();
});

describe("SearchBox", () => {
  test("placeholder states the scope", () => {
    mount({ kind: "all" });
    expect(input().placeholder).toBe("Search all sessions");
    mount({ kind: "session", id: "s1", title: "Alpha session" });
    expect(input().placeholder).toBe("Search in Alpha session");
  });

  test("a query under 2 characters makes no request", async () => {
    mount({ kind: "all" });
    await type("a");
    await settle();
    expect(calls).toEqual([]);
    expect(host.querySelector(".aur-search__drop")).toBeNull();
  });

  test("typing is debounced to one request after typing stops", async () => {
    mount({ kind: "all" });
    await type("de");
    await act(async () => { await sleep(100); });
    await type("dep");
    await act(async () => { await sleep(100); });
    await type("depl");
    expect(calls).toEqual([]);
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe("/api/preview/search?q=depl");
  });

  test("all-sessions scope sends no session and shows the session title in rows", async () => {
    mount({ kind: "all" });
    await type("deploy");
    await settle();
    expect(calls[0]).not.toContain("session=");
    const row = host.querySelector(".aur-search__hit")!;
    expect(row.textContent).toContain("Markdown");
    expect(row.textContent).toContain("Deploy notes");
    expect(row.textContent).toContain("the rollout plan");
    expect(row.textContent).toContain("Alpha session");
  });

  test("session scope sends session=<id> and omits the session title from rows", async () => {
    mount({ kind: "session", id: "my sess", title: "Alpha session" });
    await type("deploy");
    await settle();
    expect(calls[0]).toBe("/api/preview/search?q=deploy&session=my+sess");
    const row = host.querySelector(".aur-search__hit")!;
    expect(row.textContent).toContain("Deploy notes");
    expect(row.textContent).not.toContain("Alpha session");
  });

  test("keyword mode shows the keyword only note; hybrid does not", async () => {
    mount({ kind: "all" });
    await type("deploy");
    await settle();
    expect(host.textContent).toContain("keyword only");
    reply = { mode: "hybrid", total: 1, hits: [hit()] };
    await type("deploys");
    await settle();
    expect(host.textContent).not.toContain("keyword only");
    expect(host.textContent).toContain("Deploy notes");
  });

  test("an empty hit list shows No results", async () => {
    reply = keyword([]);
    mount({ kind: "all" });
    await type("zzz");
    await settle();
    expect(host.textContent).toContain("No results");
  });

  test("Escape closes the dropdown", async () => {
    mount({ kind: "all" });
    await type("deploy");
    await settle();
    expect(host.querySelector(".aur-search__drop")).not.toBeNull();
    await act(async () => {
      (reactProps(input()) as { onKeyDown: (e: unknown) => void }).onKeyDown({ key: "Escape" });
    });
    expect(host.querySelector(".aur-search__drop")).toBeNull();
  });

  test("selecting a hit navigates in-app to the artifact URL without a page load", async () => {
    let navigated = 0;
    const onNav = () => navigated++;
    window.addEventListener("aurora:navigate", onNav);
    mount({ kind: "all" });
    await type("deploy");
    await settle();
    const a = host.querySelector("a.aur-search__hit") as HTMLAnchorElement;
    expect(a.getAttribute("href")).toBe("/s/s1/a1");
    await act(async () => {
      a.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    window.removeEventListener("aurora:navigate", onNav);
    expect(window.location.pathname).toBe("/s/s1/a1");
    expect(window.location.search).toBe("");
    expect(navigated).toBe(1);
    expect(host.querySelector(".aur-search__drop")).toBeNull();
  });

  test("the query is never written to the URL", async () => {
    mount({ kind: "all" });
    await type("deploy");
    await settle();
    expect(window.location.pathname + window.location.search).toBe("/s");
  });

  test("a failed search shows the error instead of throwing", async () => {
    reply = async () => new Response(JSON.stringify({ error: "search index unavailable" }), { status: 503 });
    mount({ kind: "all" });
    await type("deploy");
    await settle();
    expect(host.textContent).toContain("search index unavailable");
  });

  test("a stale slower response does not overwrite a newer one", async () => {
    let first = true;
    reply = () => {
      const mine = first;
      first = false;
      const body = mine ? keyword([hit({ title: "OLD" })]) : keyword([hit({ title: "NEW" })]);
      return mine
        ? sleep(400).then(() => new Response(JSON.stringify(body)))
        : Promise.resolve(new Response(JSON.stringify(body)));
    };
    mount({ kind: "all" });
    await type("aa");
    await settle(300);
    await type("aab");
    await settle(700);
    expect(host.textContent).toContain("NEW");
    expect(host.textContent).not.toContain("OLD");
  });
});
