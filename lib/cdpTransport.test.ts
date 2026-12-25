import { describe, it, expect, afterEach } from "bun:test";
import { CDP_MAX_MESSAGE_BYTES, CDP_MAX_TOTAL_BYTES, openCdpTransport, type CdpLimit } from "./cdpTransport";

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

/** A WebSocket server that answers each message with `reply(message)`. */
function serve(reply: (message: string) => string) {
  server = Bun.serve({
    port: 0,
    fetch: (request, s) => (s.upgrade(request, { data: undefined }) ? undefined : new Response("", { status: 400 })),
    websocket: { maxPayloadLength: CDP_MAX_MESSAGE_BYTES, message: (ws, m) => void ws.send(reply(String(m))) },
  });
  return `ws://127.0.0.1:${server.port}/devtools/browser/x`;
}

async function open(url: string, onDrop?: (limit: CdpLimit) => void) {
  const transport = await openCdpTransport(url, onDrop);
  const received: string[] = [];
  const closed = new Promise<void>((resolve) => (transport.onclose = resolve));
  const next = () => new Promise<string>((resolve) => (transport.onmessage = (m) => (received.push(m), resolve(m))));
  return { transport, received, closed, next };
}

describe("openCdpTransport", () => {
  it("carries messages of every frame length both ways", async () => {
    const { transport, next } = await open(serve((m) => m));
    for (const length of [1, 125, 126, 65535, 65536, 7_000_000]) {
      const sent = "é".repeat(length >> 1) + "x".repeat(length % 2);
      const reply = next();
      transport.send(sent);
      expect(await reply).toBe(sent);
    }
    transport.close();
  });

  it("drops the connection, without delivering, on a message over the limit", async () => {
    const dropped: CdpLimit[] = [];
    const url = serve(() => "x".repeat(CDP_MAX_MESSAGE_BYTES + 1));
    const { transport, received, closed, next } = await open(url, (limit) => dropped.push(limit));
    void next();
    transport.send("go");
    await closed;
    expect(received).toEqual([]);
    expect(dropped).toEqual(["message"]);
  });

  it("drops the connection once everything received is over the total limit", async () => {
    const dropped: CdpLimit[] = [];
    const size = CDP_MAX_MESSAGE_BYTES - 1024;
    const url = serve(() => "x".repeat(size));
    const { transport, received, closed } = await open(url, (limit) => dropped.push(limit));
    transport.onmessage = (m) => {
      received.push(m);
      transport.send("more");
    };
    transport.send("go");
    await closed;
    expect(received).toHaveLength(Math.floor(CDP_MAX_TOTAL_BYTES / size));
    expect(dropped).toEqual(["total"]);
  });

  it("rejects an address that does not speak WebSocket", async () => {
    server = Bun.serve({ port: 0, fetch: () => new Response("no") });
    await expect(openCdpTransport(`ws://127.0.0.1:${server.port}/`)).rejects.toThrow();
  });
});
