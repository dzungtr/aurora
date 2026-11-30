import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReindexControlView, indexStatusLine } from "./ReindexControl";
import type { IndexStatus } from "./previewApi";

const status = (over: Partial<IndexStatus> = {}): IndexStatus => ({
  state: "idle",
  total: 102,
  indexed: 100,
  embedded: 0,
  pending: 0,
  model: null,
  images: false,
  last_error: null,
  ...over,
});

const render = (s: IndexStatus | null, error: string | null = null) =>
  renderToStaticMarkup(<ReindexControlView status={s} error={error} onReindex={() => {}} />);

describe("indexStatusLine", () => {
  test("reads `<indexed> of <total> indexed · embedding off` when embedding is not configured", () => {
    expect(indexStatusLine(status())).toBe("100 of 102 indexed · embedding off");
  });

  test("reads `<indexed> of <total> indexed · <embedded> embedded · model <model>` when configured", () => {
    expect(indexStatusLine(status({ model: "bge-m3", embedded: 102, pending: 0, indexed: 102 }))).toBe(
      "102 of 102 indexed · 102 embedded · model bge-m3"
    );
  });

  test("appends `<pending> pending` only when above zero", () => {
    expect(indexStatusLine(status({ model: "bge-m3", embedded: 90, pending: 12 }))).toBe(
      "100 of 102 indexed · 90 embedded · model bge-m3 · 12 pending"
    );
  });
});

describe("ReindexControlView", () => {
  test("shows the status line and an enabled Reindex button when idle", () => {
    const html = render(status());
    expect(html).toContain("100 of 102 indexed · embedding off");
    expect(html).toMatch(/<button[^>]*>Reindex<\/button>/);
    expect(html).not.toContain("disabled");
  });

  test("disables the button while running", () => {
    const html = render(status({ state: "running", indexed: 40 }));
    expect(html).toContain("40 of 102 indexed · embedding off");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Reindex<\/button>/);
  });

  test("surfaces the last indexing error", () => {
    expect(render(status({ last_error: "disk full" }))).toContain("disk full");
  });

  test("renders the button with no line before the first status arrives, and shows a request error", () => {
    const html = render(null, "Request failed: 503");
    expect(html).toContain("Reindex");
    expect(html).toContain("Request failed: 503");
    expect(html).not.toContain("indexed ·");
  });
});
