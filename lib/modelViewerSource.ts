/**
 * How the built-in model viewer's scene module is obtained for an asset (spec
 * #149, D6, H2). The module loads the one asset declared as MODEL_ASSET_NAME.
 */
// @ts-ignore imported as text, not as the module it is
import viewer from "./modelViewer.js" with { type: "text" };
import type { ModelFormat } from "./assetCheck";
import type { UpAxis } from "./artifactStore";

export const MODEL_ASSET_NAME = "model";

export function modelViewerSource(format: ModelFormat, up: UpAxis): string {
  return `${viewer}\nexport default viewer(${JSON.stringify(format)}, ${JSON.stringify(up)});\n`;
}
