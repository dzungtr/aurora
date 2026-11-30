// Which page gets which search scope (#123): session list searches all
// sessions, the stack view searches its own session, the Feed has no box.
// Static render: effects (fetch, live socket) do not run.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { installDom } from "../test/dom";
import { SessionList } from "./SessionList";
import { StackView } from "./StackView";
import { FeedView } from "./FeedView";

let dom: ReturnType<typeof installDom>;
beforeAll(() => { dom = installDom("http://localhost/s"); });
afterAll(() => dom.restore());

describe("search box per page", () => {
  test("session list searches all sessions", () => {
    const html = renderToStaticMarkup(<SessionList />);
    expect(html).toContain('placeholder="Search all sessions"');
    expect(html).toContain("Reindex");
  });

  test("stack view searches its own session", () => {
    const html = renderToStaticMarkup(<StackView sessionId="sess-1" />);
    expect(html).toContain('placeholder="Search in sess-1"');
    expect(html).not.toContain("Search all sessions");
  });

  test("the Feed has no search box", () => {
    const html = renderToStaticMarkup(<FeedView />);
    expect(html).toContain("aur-preview__top");
    expect(html).not.toContain("aur-search");
  });
});
