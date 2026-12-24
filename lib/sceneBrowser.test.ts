import { describe, expect, it } from "bun:test";
import { canRunScenes } from "./sceneBrowser";

const webkit = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ";
const chrome = (v: number) => `${webkit}Chrome/${v}.0.0.0 Safari/537.36`;
const brands = (name: string, v: number) => `"${name}";v="${v}", "Not/A)Brand";v="8", "Chromium";v="${v}"`;

describe("canRunScenes", () => {
  it("admits Chrome and Edge 152 or later, by client hints or by user agent", () => {
    for (const [ua, hints] of [
      [chrome(152), brands("Google Chrome", 152)],
      [chrome(159), brands("Microsoft Edge", 159)],
      [chrome(152), null],
      [`${chrome(153)} Edg/153.0.0.0`, null],
      [`${webkit}HeadlessChrome/159.0.0.0 Safari/537.36`, null],
      [`${webkit}Chrome/152.0.0.0 Mobile Safari/537.36`, null],
    ] as const) {
      expect(canRunScenes(ua, hints)).toBe(true);
    }
  });

  it("refuses everything else", () => {
    for (const [ua, hints] of [
      [chrome(151), brands("Google Chrome", 151)],
      [chrome(151), null],
      // client hints decide when present, whatever the user agent says
      [chrome(159), brands("Brave", 159)],
      [chrome(159), '"Chromium";v="159"'],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:160.0) Gecko/20100101 Firefox/160.0", null],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15", null],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/160.0.0.0 Mobile/15E148 Safari/604.1", null],
      [`${chrome(159)} OPR/120.0.0.0`, null],
      [`${webkit}SamsungBrowser/30.0 Chrome/159.0.0.0 Mobile Safari/537.36`, null],
      [`${webkit}Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36`, null],
      ["curl/8.0", null],
      [null, null],
    ] as const) {
      expect(canRunScenes(ua, hints)).toBe(false);
    }
  });
});
