// Search box placement (#123): the top bar shows it only when a page passes a scope.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { installDom } from "../test/dom";
import { PreviewTopBar } from "./PreviewTopBar";

let dom: ReturnType<typeof installDom>;
beforeAll(() => { dom = installDom("http://localhost/s"); });
afterAll(() => dom.restore());

describe("PreviewTopBar search box", () => {
  test("no scope, no search box", () => {
    expect(renderToStaticMarkup(<PreviewTopBar active="feed" />)).not.toContain("aur-search");
  });

  test("all-sessions scope renders the box with its placeholder", () => {
    const html = renderToStaticMarkup(<PreviewTopBar active="artifacts" searchScope={{ kind: "all" }} />);
    expect(html).toContain('placeholder="Search all sessions"');
  });

  test("session scope renders the box with the session title", () => {
    const html = renderToStaticMarkup(
      <PreviewTopBar active="artifacts" searchScope={{ kind: "session", id: "s1", title: "Alpha" }} />
    );
    expect(html).toContain('placeholder="Search in Alpha"');
  });
});
