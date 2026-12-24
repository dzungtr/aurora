/**
 * Which browsers get to run scenes (ADR-0014). Scene code is contained by
 * Connection-Allowlist, which Chrome and Edge enforce from 152 on; without it a
 * scene can reach outside hosts. This is the server's gate on what a request
 * says about itself; the scene page then checks the block is really in force.
 */

export const SCENE_MIN_CHROMIUM = 152;

export const SCENE_UNSUPPORTED_MESSAGE =
  `Live scenes need Chrome or Edge ${SCENE_MIN_CHROMIUM} or later. This browser cannot be shown to block ` +
  "a scene's network access, so the scene was not loaded.";

/** Client-hint brands of the supported browsers. */
const BRANDS = new Set(["Google Chrome", "Microsoft Edge", "HeadlessChrome"]);

/** The whole tail of a Chrome or Edge user agent, so look-alikes that add or insert a product do not match. */
const CHROME_OR_EDGE =
  /\(KHTML, like Gecko\) (?:Headless)?Chrome\/(\d+)\.[\d.]* (?:Mobile )?Safari\/537\.36(?: EdgA?\/[\d.]+)?$/;

/**
 * `clientHints` is the Sec-CH-UA header, which decides when present. Chromium
 * omits it on plain-http hosts other than loopback, where only the user agent
 * is left.
 */
export function canRunScenes(userAgent: string | null, clientHints: string | null): boolean {
  if (clientHints !== null) {
    return [...clientHints.matchAll(/"([^"]*)";v="(\d+)"/g)].some(
      ([, brand, version]) => BRANDS.has(brand!) && Number(version) >= SCENE_MIN_CHROMIUM
    );
  }
  return Number(userAgent?.match(CHROME_OR_EDGE)?.[1] ?? 0) >= SCENE_MIN_CHROMIUM;
}
