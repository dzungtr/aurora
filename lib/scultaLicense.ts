/**
 * sculta-3d is GPL-3.0-or-later, so its licence text goes wherever aurora does:
 * embedded here, which covers the compiled binary.
 */
import licence from "../node_modules/sculta-3d/LICENSE" with { type: "text" };
import { SCULTA_VERSION } from "./scultaBuilder";

export const SCULTA_LICENSE_PATH = "/licenses/sculta-3d";

export const SCULTA_LICENSE_TEXT = `aurora uses sculta-3d ${SCULTA_VERSION} (GPL-3.0-or-later).
Source: https://github.com/wrong-nebula/sculta

${licence as unknown as string}`;
