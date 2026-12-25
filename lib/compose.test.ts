import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");
const compose = Bun.YAML.parse(read("docker-compose.yml")) as any;
const { services, networks } = compose;
const on = (name: string): string[] => services[name].networks;
const shared = (a: string, b: string) => on(a).filter((n) => on(b).includes(n));

describe("the Compose browser service", () => {
  it("shares no network with aurora, and has only one, with no way out", () => {
    expect(on("browser")).toEqual(["render"]);
    expect(networks.render.internal).toBe(true);
    expect(shared("aurora", "browser")).toEqual([]);
    for (const key of ["ports", "volumes", "environment", "network_mode", "extra_hosts"]) {
      expect(services.browser[key]).toBeUndefined();
    }
  });

  it("is reached through a proxy that only forwards to its debugging port", () => {
    expect(on("browser-proxy")).toEqual(["control", "render"]);
    expect(networks.control.internal).toBe(true);
    expect(shared("aurora", "browser-proxy")).toEqual(["control"]);
    expect(services["browser-proxy"].command).toEqual(["TCP-LISTEN:9222,fork,reuseaddr", "TCP:browser:9222"]);
    expect(services["browser-proxy"].ports).toBeUndefined();
    expect(read("README.md")).toContain("AURORA_BROWSER_URL=http://browser-proxy:9222");
  });
});
