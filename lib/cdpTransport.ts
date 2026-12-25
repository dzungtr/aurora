/**
 * WebSocket client for the DevTools connection, as a puppeteer transport.
 * Scene code decides how much the browser sends, so a message over the limit
 * must be refused by its declared length, before it is held in memory. Bun's
 * `ws`, which puppeteer would otherwise use, ignores `maxPayload`.
 */
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import type { ConnectionTransport } from "puppeteer-core";

/** Room for a 1280x1280 still of pure noise, about 7 MB as base64. */
export const CDP_MAX_MESSAGE_BYTES = 12 * 1024 * 1024;

const TEXT = 0x1;
const CONTINUATION = 0x0;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;

/** A client frame, which the protocol requires to be masked. */
function frame(opcode: number, payload: Buffer): Buffer {
  const { length } = payload;
  const extended = length < 126 ? 0 : length < 65536 ? 2 : 8;
  const header = Buffer.alloc(2 + extended + 4);
  header[0] = 0x80 | opcode;
  header[1] = 0x80 | (extended === 0 ? length : extended === 2 ? 126 : 127);
  if (extended === 2) header.writeUInt16BE(length, 2);
  if (extended === 8) header.writeBigUInt64BE(BigInt(length), 2);
  const mask = randomBytes(4);
  mask.copy(header, 2 + extended);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i]! ^= mask[i & 3]!;
  return Buffer.concat([header, masked]);
}

/** Connects to a `ws://` URL. */
export function openCdpTransport(url: string): Promise<ConnectionTransport> {
  const { hostname, port, pathname, host } = new URL(url);
  const socket = connect(Number(port || 80), hostname.replace(/^\[|\]$/g, ""));
  const key = randomBytes(16).toString("base64");
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");

  // Received and not yet consumed. Joined only once `wanted` bytes are in, so
  // that a large frame is not copied again for every chunk of it.
  let chunks: Buffer[] = [];
  let size = 0;
  let wanted = 1;
  let upgraded = false;
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;

  const transport: ConnectionTransport = {
    send(message) {
      if (!socket.destroyed) socket.write(frame(TEXT, Buffer.from(message)));
    },
    close() {
      if (!socket.destroyed) socket.end(frame(CLOSE, Buffer.alloc(0)));
      // The browser closes its end in reply; this is for one that does not.
      setTimeout(() => socket.destroy(), 1000).unref();
    },
  };

  const drop = (reason: string) => {
    console.error(`Rendering browser connection dropped: ${reason}`);
    chunks = [];
    fragments = [];
    socket.destroy();
  };

  /** Takes one frame off `buffer`; returns what is left, or null if more bytes are needed. */
  function readFrame(buffer: Buffer): Buffer | null {
    wanted = 2;
    if (buffer.length < wanted) return null;
    const short = buffer[1]! & 0x7f;
    const start = short < 126 ? 2 : short === 126 ? 4 : 10;
    wanted = start;
    if (buffer.length < wanted) return null;
    const length = short < 126 ? short : short === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
    if (fragmentBytes + length > CDP_MAX_MESSAGE_BYTES) {
      drop(`a message was over ${CDP_MAX_MESSAGE_BYTES} bytes`);
      return null;
    }
    wanted = start + length;
    if (buffer.length < wanted) return null;
    const opcode = buffer[0]! & 0x0f;
    const payload = buffer.subarray(start, wanted);
    if (opcode === PING) socket.write(frame(PONG, payload));
    else if (opcode === CLOSE) transport.close();
    else if (opcode === TEXT || opcode === CONTINUATION) {
      fragments.push(payload);
      fragmentBytes += length;
      if (buffer[0]! & 0x80) {
        const message = Buffer.concat(fragments).toString();
        fragments = [];
        fragmentBytes = 0;
        transport.onmessage?.(message);
      }
    }
    return buffer.subarray(wanted);
  }

  return new Promise((resolve, reject) => {
    socket.on("connect", () => {
      socket.write(
        `GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    socket.on("error", reject);
    socket.on("close", () => {
      reject(new Error(`No WebSocket at ${url}`));
      transport.onclose?.();
    });
    socket.on("data", (chunk: Buffer) => {
      if (socket.destroyed) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size < wanted) return;
      let buffer: Buffer = Buffer.concat(chunks);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        const head = buffer.subarray(0, end).toString();
        if (end < 0 && buffer.length < 16_384) {
          chunks = [buffer];
          return;
        }
        if (end < 0 || !head.startsWith("HTTP/1.1 101") || !head.includes(accept)) return void socket.destroy();
        upgraded = true;
        buffer = buffer.subarray(end + 4);
        resolve(transport);
      }
      for (let rest = readFrame(buffer); rest; rest = readFrame(buffer)) buffer = rest;
      chunks = [buffer];
      size = buffer.length;
    });
  });
}
