// Tiny model and lighting files built in code, so tests commit no real model.
// The cube is 1 wide (x), 1 deep (y) and 3 tall (z): Z-up, so `up: "z"` stands it upright.
import { crc32, deflateSync } from "node:zlib";

const [W, D, H] = [0.5, 0.5, 1.5];
const CORNERS: [number, number, number][] = [
  [-W, -D, -H], [W, -D, -H], [W, D, -H], [-W, D, -H],
  [-W, -D, H], [W, -D, H], [W, D, H], [-W, D, H],
];
const TRIANGLES = [
  [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
  [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
];

export function binaryStl(): Buffer {
  const out = Buffer.alloc(84 + 50 * TRIANGLES.length);
  out.writeUInt32LE(TRIANGLES.length, 80);
  TRIANGLES.forEach((triangle, i) => {
    triangle.forEach((corner, v) => {
      CORNERS[corner]!.forEach((n, axis) => out.writeFloatLE(n, 84 + 50 * i + 12 + 12 * v + 4 * axis));
    });
  });
  return out;
}

export function asciiStl(): Buffer {
  const facets = TRIANGLES.map(
    (t) => `facet normal 0 0 0\nouter loop\n${t.map((c) => `vertex ${CORNERS[c]!.join(" ")}`).join("\n")}\nendloop\nendfacet`
  );
  return Buffer.from(`solid cube\n${facets.join("\n")}\nendsolid cube\n`);
}

export function obj(): Buffer {
  const lines = [
    ...CORNERS.map((c) => `v ${c.join(" ")}`),
    ...TRIANGLES.map((t) => `f ${t.map((i) => i + 1).join(" ")}`),
  ];
  return Buffer.from(`# cube\n${lines.join("\n")}\n`);
}

export function ply(): Buffer {
  const header = [
    "ply", "format ascii 1.0", `element vertex ${CORNERS.length}`,
    "property float x", "property float y", "property float z",
    `element face ${TRIANGLES.length}`, "property list uchar int vertex_indices", "end_header",
  ];
  const body = [...CORNERS.map((c) => c.join(" ")), ...TRIANGLES.map((t) => `3 ${t.join(" ")}`)];
  return Buffer.from(`${[...header, ...body].join("\n")}\n`);
}

/** A flat (uncompressed scanline) Radiance picture, one colour. */
export function hdr(): Buffer {
  const header = "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 4\n";
  return Buffer.concat([Buffer.from(header), Buffer.from(Array(8).fill([128, 64, 32, 129]).flat())]);
}

/** A one-colour PNG. */
export function png(r: number, g: number, b: number, size = 4): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.from([0, ...Array(size).fill([r, g, b]).flat()]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(Buffer.concat(Array(size).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Wrap a glTF JSON document and its binary chunk as a .glb. */
export function glbFrom(json: unknown, bin?: Buffer, version = 2): Buffer {
  const pad = (data: Buffer, fill: number) => Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4, fill)]);
  const chunk = (type: number, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(data.length, 0);
    head.writeUInt32LE(type, 4);
    return Buffer.concat([head, data]);
  };
  const chunks = Buffer.concat([
    chunk(0x4e4f534a, pad(Buffer.from(JSON.stringify(json)), 0x20)),
    ...(bin ? [chunk(0x004e4942, pad(bin, 0))] : []),
  ]);
  const header = Buffer.alloc(12);
  header.write("glTF");
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(12 + chunks.length, 8);
  return Buffer.concat([header, chunks]);
}

/** The cube as a .glb, unlit so its colour is exact; `texture` is a PNG stored inside the file. */
export function glb(texture?: Buffer): Buffer {
  const positions = Buffer.from(new Float32Array(TRIANGLES.flatMap((t) => t.flatMap((c) => CORNERS[c]!))).buffer);
  const uvs = Buffer.from(new Float32Array(TRIANGLES.flatMap(() => [0, 0, 1, 0, 1, 1])).buffer);
  const count = TRIANGLES.length * 3;
  const parts = [positions, uvs, ...(texture ? [texture] : [])];
  const padded = parts.map((p) => Buffer.concat([p, Buffer.alloc((4 - (p.length % 4)) % 4)]));
  const bufferViews = parts.map((part, i) => ({
    buffer: 0,
    byteOffset: padded.slice(0, i).reduce((sum, p) => sum + p.length, 0),
    byteLength: part.length,
  }));
  const bin = Buffer.concat(padded);
  return glbFrom(
    {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      materials: [
        {
          pbrMetallicRoughness: texture ? { baseColorTexture: { index: 0 } } : { baseColorFactor: [1, 0.4, 0, 1] },
          extensions: { KHR_materials_unlit: {} },
          doubleSided: true,
        },
      ],
      ...(texture ? { textures: [{ source: 0 }], images: [{ bufferView: 2, mimeType: "image/png" }] } : {}),
      accessors: [
        { bufferView: 0, componentType: 5126, count, type: "VEC3", min: [-W, -D, -H], max: [W, D, H] },
        { bufferView: 1, componentType: 5126, count, type: "VEC2" },
      ],
      bufferViews,
      buffers: [{ byteLength: bin.length }],
    },
    bin
  );
}
