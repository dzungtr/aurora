import { describe, expect, it } from "bun:test";
import { checkAsset } from "./assetCheck";
import { asciiStl, binaryStl, glb, glbFrom, hdr, obj, ply, png } from "./tinyAssets";

const why = (format: Parameters<typeof checkAsset>[0], bytes: Uint8Array) => {
  const result = checkAsset(format, bytes);
  return result.ok ? "ok" : result.message;
};
const gltf = (extra: object) => glbFrom({ asset: { version: "2.0" }, ...extra });

describe("checkAsset", () => {
  it("accepts a tiny file of each format", () => {
    for (const [format, bytes] of [
      ["glb", glb()],
      ["glb", glb(png(0, 255, 0))],
      ["stl", binaryStl()],
      ["stl", asciiStl()],
      ["obj", obj()],
      ["ply", ply()],
      ["hdr", hdr()],
    ] as const) {
      expect(why(format, bytes)).toBe("ok");
    }
  });

  it("refuses text named as any format, naming the format", () => {
    for (const format of ["glb", "stl", "obj", "ply", "hdr"] as const) {
      expect(why(format, Buffer.from("just some text\n"))).toContain(`.${format}`);
    }
  });

  it("refuses an empty file and another format's bytes", () => {
    for (const format of ["glb", "stl", "obj", "ply", "hdr"] as const) {
      expect(why(format, new Uint8Array())).not.toBe("ok");
      expect(why(format, png(1, 2, 3))).not.toBe("ok");
    }
  });

  it("refuses a .glb that is not version 2 or is cut short", () => {
    expect(why("glb", glbFrom({ asset: { version: "1.0" } }, undefined, 1))).toContain("version 1");
    expect(why("glb", glb().subarray(0, 100))).not.toBe("ok");
    const badJson = glbFrom({});
    badJson.write("{{{{", 20);
    expect(why("glb", badJson)).toContain("JSON");
  });

  it("names the extension that is not supported", () => {
    for (const name of ["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_texture_basisu", "VENDOR_thing"]) {
      expect(why("glb", gltf({ extensionsUsed: [name], extensionsRequired: [name] }))).toContain(name);
    }
  });

  it("refuses Draco even when optional, since the loader cannot skip it", () => {
    expect(why("glb", gltf({ extensionsUsed: ["KHR_draco_mesh_compression"] }))).toContain("KHR_draco_mesh_compression");
  });

  it("accepts other compression that is only optional, and supported required extensions", () => {
    expect(why("glb", gltf({ extensionsUsed: ["EXT_meshopt_compression"] }))).toBe("ok");
    const used = ["KHR_mesh_quantization", "KHR_materials_unlit"];
    expect(why("glb", gltf({ extensionsUsed: used, extensionsRequired: used }))).toBe("ok");
  });

  it("refuses a .glb that refers to an outside buffer or image", () => {
    expect(why("glb", gltf({ buffers: [{ uri: "mesh.bin", byteLength: 4 }] }))).toContain("mesh.bin");
    expect(why("glb", gltf({ images: [{ uri: "https://example.com/a.png" }] }))).toContain("https://example.com/a.png");
  });

  it("refuses data: URIs, which the scene page cannot fetch", () => {
    expect(why("glb", gltf({ buffers: [{ uri: "data:application/octet-stream;base64,AAAA", byteLength: 3 }] }))).toContain("data:");
  });

  it("accepts an .hdr header with CRLF line ends", () => {
    const crlf = Buffer.from(hdr().toString("latin1").replaceAll("\n", "\r\n"), "latin1");
    expect(why("hdr", crlf)).toBe("ok");
  });

  it("answers quickly for an .hdr header of blank lines", () => {
    for (const blank of ["\n", "\r\n", " \n"]) {
      const started = performance.now();
      expect(why("hdr", Buffer.from(`#?RADIANCE\n${blank.repeat(65536)}`))).not.toBe("ok");
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});
