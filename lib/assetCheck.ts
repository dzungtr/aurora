/**
 * Asset check (spec #149, D1): do the bytes look like the format they are
 * pushed as, and can the scene page load them? Pure: it reads headers and, for
 * .glb, the JSON chunk. It never runs or fully decodes the file.
 */

export const MODEL_FORMATS = ["glb", "stl", "obj", "ply"] as const;
export const ASSET_FORMATS = [...MODEL_FORMATS, "hdr"] as const;
export type ModelFormat = (typeof MODEL_FORMATS)[number];
export type AssetFormat = (typeof ASSET_FORMATS)[number];

export const ASSET_MIME: Record<AssetFormat, string> = {
  glb: "model/gltf-binary",
  stl: "model/stl",
  obj: "model/obj",
  ply: "model/ply",
  hdr: "image/vnd.radiance",
};

export const isModelFormat = (format: unknown): format is ModelFormat =>
  (MODEL_FORMATS as readonly unknown[]).includes(format);

export type AssetCheck = { ok: true } | { ok: false; message: string };

/** Precondition: `bytes` are within the size cap. */
export function checkAsset(format: AssetFormat, bytes: Uint8Array): AssetCheck {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const problem = PROBLEMS[format](data);
  return problem === null ? { ok: true } : { ok: false, message: problem };
}

const PROBLEMS: Record<AssetFormat, (data: Buffer) => string | null> = {
  glb: glbProblem,
  stl: stlProblem,
  obj: objProblem,
  ply: plyProblem,
  hdr: hdrProblem,
};

const notA = (format: AssetFormat, why: string) => `Not a .${format} file: ${why}.`;

/**
 * What Three's GLTFLoader reads without a WebAssembly decoder, which the scene
 * page's policy does not allow (no Draco, Meshopt or KTX2).
 */
const SUPPORTED_EXTENSIONS = new Set([
  "EXT_materials_bump",
  "EXT_mesh_gpu_instancing",
  "EXT_texture_avif",
  "EXT_texture_webp",
  "KHR_lights_punctual",
  "KHR_materials_anisotropy",
  "KHR_materials_clearcoat",
  "KHR_materials_diffuse_roughness",
  "KHR_materials_dispersion",
  "KHR_materials_emissive_strength",
  "KHR_materials_ior",
  "KHR_materials_iridescence",
  "KHR_materials_sheen",
  "KHR_materials_specular",
  "KHR_materials_transmission",
  "KHR_materials_unlit",
  "KHR_materials_volume",
  "KHR_mesh_quantization",
  "KHR_texture_transform",
]);
/** The loader needs a Draco decoder even when the file only lists it as used. */
const DRACO = "KHR_draco_mesh_compression";

const JSON_CHUNK = 0x4e4f534a;

function glbProblem(data: Buffer): string | null {
  if (data.length < 20 || data.toString("latin1", 0, 4) !== "glTF") return notA("glb", "it does not start with a glTF header");
  const version = data.readUInt32LE(4);
  if (version !== 2) return `This .glb is version ${version}; only version 2 is supported.`;
  const length = data.readUInt32LE(8);
  const jsonLength = data.readUInt32LE(12);
  if (length > data.length || 20 + jsonLength > length || data.readUInt32LE(16) !== JSON_CHUNK) {
    return notA("glb", "it is cut short or its first chunk is not JSON");
  }
  let json: any;
  try {
    json = JSON.parse(data.toString("utf8", 20, 20 + jsonLength));
  } catch {
    return notA("glb", "its JSON chunk cannot be parsed");
  }
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  const unsupported =
    list(json?.extensionsRequired).find((name) => !SUPPORTED_EXTENSIONS.has(name)) ??
    list(json?.extensionsUsed).find((name) => name === DRACO);
  if (unsupported !== undefined) {
    return `This .glb needs the extension ${unsupported}, which is not supported. Export it again without compression.`;
  }
  for (const { uri } of [...list(json?.buffers), ...list(json?.images)].map((entry) => entry ?? {})) {
    if (typeof uri !== "string") continue;
    // The scene page may fetch blob: and asset URLs only, so a data: URI would not load either.
    const what = uri.startsWith("data:") ? "a data: URI" : `the outside file "${uri.slice(0, 200)}"`;
    return `This .glb refers to ${what}. Export it again with every buffer and image stored inside the .glb.`;
  }
  return null;
}

function stlProblem(data: Buffer): string | null {
  // Binary: an 80-byte header, a triangle count, then 50 bytes a triangle.
  const count = data.length >= 84 ? data.readUInt32LE(80) : 0;
  if (count > 0 && data.length === 84 + 50 * count) return null;
  const start = data.toString("latin1", 0, 4096);
  if (/^\s*solid\b/.test(start) && /\bfacet\s+normal\b/.test(start) && /\bvertex\s/.test(start)) return null;
  return notA("stl", "it is neither a binary STL of the stated triangle count nor an ASCII STL");
}

function objProblem(data: Buffer): string | null {
  const vertex = /^[ \t]*v[ \t]+[-+.\d]+(?:e[-+]?\d+)?[ \t]+[-+.\d]/im;
  if (!data.includes(0) && vertex.test(data.toString("latin1"))) return null;
  return notA("obj", "it has no vertex lines");
}

function plyProblem(data: Buffer): string | null {
  const header = data.toString("latin1", 0, 65536);
  if (
    /^ply\r?\n/.test(header) &&
    /^format (ascii|binary_little_endian|binary_big_endian) 1\.0\r?$/m.test(header) &&
    /^element vertex \d+/m.test(header) &&
    /^end_header\r?$/m.test(header)
  ) {
    return null;
  }
  return notA("ply", "its header is missing or incomplete");
}

function hdrProblem(data: Buffer): string | null {
  const header = data.toString("latin1", 0, 65536);
  if (/^#\?\S+/.test(header) && /^[ \t]*FORMAT=32-bit_rle_rgbe[ \t]*$/m.test(header) && /^[ \t]*-Y[ \t]+\d+[ \t]+\+X[ \t]+\d+/m.test(header)) {
    return null;
  }
  return notA("hdr", "it has no Radiance RGBE header");
}
