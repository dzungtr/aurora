import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import type { ChartData, ChartType } from "./chartContract";
import { writeFileSync, renameSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { sniffAudioMime } from "./audioMime";
import { cleanMime } from "./mediaMime";
import { ASSET_MIME, type AssetFormat } from "./assetCheck";
import { isSceneAssetType, scenesUsing } from "./sceneAssets";

/** Fails a push when base64/url media exceeds the shared size cap. */
export class MediaSizeCapError extends Error {
  constructor(size: number, cap: number, advice = "Fallback: write the file to disk and push by local path.") {
    super(`Media source is ${(size / 1048576).toFixed(1)} MiB, over the ${(cap / 1048576).toFixed(0)} MiB cap. ${advice}`);
    this.name = "MediaSizeCapError";
  }
}

export class MediaSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaSourceError";
  }
}

/** Default cap for base64 and url media pushes; path pushes are not capped. */
export const DEFAULT_MEDIA_SIZE_CAP = 50 * 1024 * 1024;

/**
 * Media source variants. Exactly one is present; all are snapshotted into the
 * artifact store on receipt so artifacts survive agent temp-file cleanup.
 */
export type MediaSource =
  | { path: string }
  | { base64: string; mime: string }
  | { url: string };

export class InvalidArtifactIdError extends Error {
  constructor(id: string) {
    super(`Invalid id (allowed: alphanumerics, dot, underscore, hyphen, max 128 chars): ${id}`);
    this.name = "InvalidArtifactIdError";
  }
}

export interface SessionMeta {
  session_id: string;
  title: string;
  created_at: string;
  last_activity: string;
  /** Absent = ordinary session. "channel" is sticky and enables prune-on-push (ADR-0009). */
  kind?: "channel";
  /** Channels only: artifacts whose updated_at is older than this many days are pruned on push. */
  retention_days?: number;
}

/** Channel declaration carried by a push; creates or upgrades the session (ADR-0009). */
export interface ChannelOptions {
  retention_days?: number;
}

/** Retention applied when a session first becomes a channel without an explicit value. */
export const DEFAULT_CHANNEL_RETENTION_DAYS = 30;

/** One page of `ArtifactStore.listSessions`, plus the full session count. */
export interface SessionPage {
  sessions: SessionMeta[];
  total: number;
}

export interface ArtifactMeta {
  artifact_id: string;
  /** per-session monotonically increasing append order; stable sort key */
  seq: number;
  type: string;
  title: string;
  created_at: string;
  updated_at: string;
  /** media artifacts: mime type of the snapshot blob */
  mime?: string;
  /** media artifacts: snapshot byte size */
  size?: number;
  /** audio artifacts: optional transcript (lyrics, narration text) */
  transcript?: string;
  /** scene and asset artifacts: optional description, the searchable summary of the content */
  description?: string;
  /** asset artifacts: the format of the stored file */
  format?: AssetFormat;
  /** Sculta models: the version that built the file from the source stored beside it */
  sculta_version?: string;
  /** model assets: which axis of the model points up, for the built-in viewer */
  up?: UpAxis;
  /** scene artifacts: the artifacts of its session that the code loads, name to artifact_id */
  assets?: Record<string, string>;
}

export type UpAxis = "y" | "z";

export interface PushAssetInput {
  session_id: string;
  title: string;
  format: AssetFormat;
  /** The file: already through `checkAsset`, or built from `sculta.source` */
  bytes: Uint8Array;
  /** Sculta models: the source exactly as pushed, and the version that built `bytes` */
  sculta?: { source: Uint8Array; version: string };
  /** Model formats only */
  up?: UpAxis;
  description?: string;
  artifact_id?: string;
  session_title?: string;
}

/** The file shown for an asset. */
export interface AssetFile {
  format: AssetFormat;
  bytes: Uint8Array;
}

export interface PushMediaInput {
  session_id: string;
  title: string;
  /** "image", "video", or "audio" — determines the tool and the UI renderer */
  type: "image" | "video" | "audio";
  source: MediaSource;
  artifact_id?: string;
  session_title?: string;
  size_cap?: number;
  /** audio: optional transcript persisted with the artifact metadata */
  transcript?: string;
  channel?: ChannelOptions;
}

export interface PushMarkdownInput {
  session_id: string;
  title: string;
  content: string;
  artifact_id?: string;
  session_title?: string;
  /** artifact kind, defaults to "markdown"; set to "mermaid" by pushMermaid */
  type?: string;
  /** declare/upgrade the session as a channel (sticky), optionally setting retention */
  channel?: ChannelOptions;
  /** scene artifacts: stored in the metadata */
  description?: string;
  assets?: Record<string, string>;
}

export interface PushChartInput {
  session_id: string;
  title: string;
  chart_type: ChartType;
  data: ChartData;
  artifact_id?: string;
  session_title?: string;
}

export interface PushResult {
  session: SessionMeta;
  artifact: ArtifactMeta;
  /** true when the push created a new artifact, false when it replaced one in place */
  created: boolean;
  /** ids of artifacts pruned from a channel by this push (empty for ordinary sessions) */
  pruned: string[];
}

/**
 * Session and artifact ids are used as directory names on disk, so they must
 * be restricted to a safe charset; anything else is rejected up front.
 */
export function validateId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new InvalidArtifactIdError(id);
  }
}

function atomicWriteBufferSync(path: string, data: Uint8Array) {
  const tmp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function atomicWriteFileSync(path: string, data: string) {
  const tmp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(tmp, data, "utf-8");
  renameSync(tmp, path);
}

export function sessionDir(baseDir: string, sessionId: string) {
  return join(baseDir, "sessions", sessionId);
}

export function artifactDir(baseDir: string, sessionId: string, artifactId: string) {
  return join(sessionDir(baseDir, sessionId), "artifacts", artifactId);
}

const SCULTA_SOURCE_FILE = "source.sculta";

export class ArtifactStore {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  async getSession(sessionId: string): Promise<SessionMeta | null> {
    try {
      return JSON.parse(await readFile(join(sessionDir(this.baseDir, sessionId), "meta.json"), "utf-8"));
    } catch {
      return null;
    }
  }

  /** Every session, most recent activity first (unpaginated). */
  async listSessions(): Promise<SessionMeta[]>;
  /**
   * One page of sessions, most recent activity first. `total` is the full
   * unpaginated count so callers can page without ever seeing every session.
   */
  async listSessions(offset: number, limit: number): Promise<SessionPage>;
  async listSessions(offset?: number, limit?: number): Promise<SessionMeta[] | SessionPage> {
    const sessions = await this.readSessionsByActivity();
    if (offset === undefined) return sessions;
    const start = Math.max(0, offset);
    const size = Math.max(0, limit ?? sessions.length);
    return { sessions: sessions.slice(start, start + size), total: sessions.length };
  }

  private async readSessionsByActivity(): Promise<SessionMeta[]> {
    let entries;
    try {
      entries = await readdir(join(this.baseDir, "sessions"), { withFileTypes: true });
    } catch {
      return [];
    }
    const sessions: SessionMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = await this.getSession(entry.name);
      if (meta) sessions.push(meta);
    }
    return sessions.sort((a, b) => b.last_activity.localeCompare(a.last_activity));
  }

  async getArtifactMeta(sessionId: string, artifactId: string): Promise<ArtifactMeta | null> {
    // ids become path segments; reject traversal attempts before touching disk
    validateId(sessionId);
    validateId(artifactId);
    try {
      return JSON.parse(
        await readFile(join(artifactDir(this.baseDir, sessionId, artifactId), "meta.json"), "utf-8")
      );
    } catch {
      return null;
    }
  }

  async getArtifact(
    sessionId: string,
    artifactId: string
  ): Promise<{ meta: ArtifactMeta; content: string } | null> {
    const meta = await this.getArtifactMeta(sessionId, artifactId);
    if (!meta) return null;
    const file = contentFile(meta.type);
    let content = "";
    try {
      content = await readFile(join(artifactDir(this.baseDir, sessionId, artifactId), file), "utf-8");
    } catch {
      // keep empty content rather than dropping the meta
    }
    return { meta, content };
  }

  async listArtifacts(sessionId: string): Promise<ArtifactMeta[]> {
    let entries;
    try {
      entries = await readdir(join(sessionDir(this.baseDir, sessionId), "artifacts"), {
        withFileTypes: true,
      });
    } catch {
      return [];
    }
    const artifacts: ArtifactMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = await this.getArtifactMeta(sessionId, entry.name);
      if (meta) artifacts.push(meta);
    }
    return artifacts.sort((a, b) => a.seq - b.seq);
  }

  /**
   * First push to an unseen session implicitly creates it (session_title
   * honored only at creation). Returns the (possibly newly created) session
   * meta with last_activity bumped to `now`. `channel` creates or upgrades the
   * session to a channel: kind is sticky, retention defaults to 30 on first
   * upgrade, and a supplied retention_days always wins (ADR-0009).
   */
  private async ensureSession(
    sessionId: string,
    sessionTitle: string | undefined,
    now: string,
    channel?: ChannelOptions
  ) {
    const sDir = sessionDir(this.baseDir, sessionId);
    const existing = await this.getSession(sessionId);
    const session: SessionMeta = existing
      ? { ...existing, last_activity: now }
      : {
          session_id: sessionId,
          title: sessionTitle?.trim() || sessionId,
          created_at: now,
          last_activity: now,
        };
    if (channel) {
      session.kind = "channel";
      session.retention_days =
        channel.retention_days ?? session.retention_days ?? DEFAULT_CHANNEL_RETENTION_DAYS;
    }
    if (!existing) await mkdir(sDir, { recursive: true });
    atomicWriteFileSync(join(sDir, "meta.json"), JSON.stringify(session, null, 2));
    return session;
  }

  /**
   * Delete a channel's artifacts whose updated_at is older than
   * `now - retention_days`, except `keepArtifactId`. No-op for ordinary or
   * unknown sessions; never touches other sessions or the session itself.
   * An asset or image that a remaining scene uses is kept (spec #149, D4).
   * Returns the removed artifact ids (ADR-0009).
   */
  async pruneChannel(sessionId: string, now: string, keepArtifactId: string): Promise<string[]> {
    validateId(sessionId);
    const session = await this.getSession(sessionId);
    if (!session || session.kind !== "channel") return [];
    const days = session.retention_days ?? DEFAULT_CHANNEL_RETENTION_DAYS;
    const cutoff = Date.parse(now) - days * 86_400_000;
    const removed: string[] = [];
    const artifacts = await this.listArtifacts(sessionId);
    const expired = new Set(
      artifacts.filter((meta) => {
        const updated = Date.parse(meta.updated_at);
        return meta.artifact_id !== keepArtifactId && !Number.isNaN(updated) && updated < cutoff;
      })
    );
    const remaining = artifacts.filter((meta) => !expired.has(meta));
    for (const meta of expired) {
      if (isSceneAssetType(meta.type) && scenesUsing(remaining, meta.artifact_id).length > 0) continue;
      await this.removeArtifact(sessionId, meta.artifact_id);
      removed.push(meta.artifact_id);
    }
    return removed;
  }

  /**
   * Delete one artifact by id (explicit human action from the browser UI;
   * not exposed over MCP). Returns false when the artifact does not exist.
   * The session survives even when its last artifact is removed.
   */
  async deleteArtifact(sessionId: string, artifactId: string): Promise<boolean> {
    if (!(await this.getArtifactMeta(sessionId, artifactId))) return false;
    await this.removeArtifact(sessionId, artifactId);
    return true;
  }

  private async removeArtifact(sessionId: string, artifactId: string): Promise<void> {
    await rm(artifactDir(this.baseDir, sessionId, artifactId), { recursive: true, force: true });
  }

  /**
   * Snapshot media bytes into the store as an immutable blob. Sources:
   * local absolute path (uncapped), inline base64+mime, or remote url
   * (fetched server-side). base64 and url are subject to the shared size
   * cap — exceeding it fails with MediaSizeCapError.
   */
  async pushMedia(input: PushMediaInput): Promise<PushResult> {
    validateId(input.session_id);
    if (input.artifact_id !== undefined) validateId(input.artifact_id);

    const cap = input.size_cap ?? DEFAULT_MEDIA_SIZE_CAP;
    let { bytes, mime } = await snapshotMedia(input.source, cap);
    // Audio mimes are sniffed from bytes first (providers ignore requested
    // formats, pushed files carry agent-declared mimes); sniff-miss falls
    // back to the declared mime without error.
    if (input.type === "audio") mime = sniffAudioMime(bytes, mime);
    mime = checkedMediaMime(input.type, mime);

    const now = new Date().toISOString();
    const session = await this.ensureSession(input.session_id, input.session_title, now, input.channel);

    const aDir = join(sessionDir(this.baseDir, input.session_id), "artifacts");
    await mkdir(aDir, { recursive: true });

    const artifactId = input.artifact_id ?? randomUUID();
    const dir = artifactDir(this.baseDir, input.session_id, artifactId);
    const existing = await this.getArtifactMeta(input.session_id, artifactId);
    // max(seq)+1 (not length+1) so ordering stays stable after future deletions
    // and concurrent pushes cannot derive the same seq from a mid-list count
    const seq = existing?.seq
      ?? Math.max(0, ...(await this.listArtifacts(input.session_id)).map((a) => a.seq)) + 1;
    const artifact: ArtifactMeta = {
      artifact_id: artifactId,
      type: input.type,
      seq,
      title: input.title,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      mime,
      size: bytes.byteLength,
      ...(input.transcript !== undefined ? { transcript: input.transcript } : {}),
    };

    await mkdir(dir, { recursive: true });
    atomicWriteFileSync(join(dir, "meta.json"), JSON.stringify(artifact, null, 2));
    atomicWriteBufferSync(join(dir, "blob"), bytes);

    const pruned = await this.pruneChannel(input.session_id, now, artifactId);
    return { session, artifact, created: !existing, pruned };
  }

  /**
   * Push an asset (spec #149, D3): the exact bytes are stored. Same
   * session/replace semantics as pushMarkdown.
   */
  async pushAsset(input: PushAssetInput): Promise<PushResult> {
    validateId(input.session_id);
    if (input.artifact_id !== undefined) validateId(input.artifact_id);

    const now = new Date().toISOString();
    const session = await this.ensureSession(input.session_id, input.session_title, now);
    await mkdir(join(sessionDir(this.baseDir, input.session_id), "artifacts"), { recursive: true });

    const artifactId = input.artifact_id ?? randomUUID();
    const dir = artifactDir(this.baseDir, input.session_id, artifactId);
    const existing = await this.getArtifactMeta(input.session_id, artifactId);
    const seq = existing?.seq
      ?? Math.max(0, ...(await this.listArtifacts(input.session_id)).map((a) => a.seq)) + 1;
    const artifact: ArtifactMeta = {
      artifact_id: artifactId,
      type: "asset",
      seq,
      title: input.title,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      mime: ASSET_MIME[input.format],
      size: input.bytes.byteLength,
      format: input.format,
      ...(input.format === "hdr" ? {} : { up: input.up ?? "y" }),
      ...(input.sculta ? { sculta_version: input.sculta.version } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
    };

    await mkdir(dir, { recursive: true });
    // The file first, so that the new metadata is never read beside the old file.
    atomicWriteBufferSync(join(dir, "blob"), input.bytes);
    if (input.sculta) atomicWriteBufferSync(join(dir, SCULTA_SOURCE_FILE), input.sculta.source);
    else await rm(join(dir, SCULTA_SOURCE_FILE), { force: true });
    atomicWriteFileSync(join(dir, "meta.json"), JSON.stringify(artifact, null, 2));

    const pruned = await this.pruneChannel(input.session_id, now, artifactId);
    return { session, artifact, created: !existing, pruned };
  }

  /**
   * The one lookup for the file to show for an asset (spec #149, H1): the model
   * viewer, scenes and the renderer all take it from here. Null when the
   * artifact is not an asset or its file is gone.
   */
  async assetFile(sessionId: string, artifactId: string): Promise<AssetFile | null> {
    const meta = await this.getArtifactMeta(sessionId, artifactId);
    if (meta?.type !== "asset" || !meta.format) return null;
    const path = await this.blobPath(sessionId, artifactId);
    return path === null ? null : { format: meta.format, bytes: await Bun.file(path).bytes() };
  }

  /** A Sculta model's source, or null when the artifact is not one. */
  async scultaSource(sessionId: string, artifactId: string): Promise<string | null> {
    const meta = await this.getArtifactMeta(sessionId, artifactId);
    if (!meta?.sculta_version) return null;
    return readFile(join(artifactDir(this.baseDir, sessionId, artifactId), SCULTA_SOURCE_FILE), "utf-8");
  }

  /**
   * The file a scene loads for an artifact it uses: an asset's display file or
   * an image (spec #149, D1). Null for anything else, and when the file is gone.
   */
  async sceneAsset(sessionId: string, artifactId: string): Promise<{ mime: string; bytes: Uint8Array } | null> {
    const meta = await this.getArtifactMeta(sessionId, artifactId);
    if (!meta || !isSceneAssetType(meta.type)) return null;
    if (meta.type === "asset") {
      const file = await this.assetFile(sessionId, artifactId);
      return file && { mime: ASSET_MIME[file.format], bytes: file.bytes };
    }
    const path = await this.blobPath(sessionId, artifactId);
    if (path === null) return null;
    const mime = cleanMime((meta.mime ?? "").split(";")[0]!) ?? "application/octet-stream";
    return { mime, bytes: await Bun.file(path).bytes() };
  }

  /** The scenes of a session that use an artifact. */
  async scenesUsing(sessionId: string, artifactId: string): Promise<ArtifactMeta[]> {
    return scenesUsing(await this.listArtifacts(sessionId), artifactId);
  }

  /** Absolute path of a media artifact's snapshot blob, or null if none. */
  async blobPath(sessionId: string, artifactId: string): Promise<string | null> {
    const meta = await this.getArtifactMeta(sessionId, artifactId);
    if (!meta) return null;
    const p = join(artifactDir(this.baseDir, sessionId, artifactId), "blob");
    return (await Bun.file(p).exists()) ? p : null;
  }

  /** Remove a session and all its artifacts from disk. */
  async deleteSession(sessionId: string): Promise<boolean> {
    validateId(sessionId);
    if (!(await this.getSession(sessionId))) return false;
    await rm(sessionDir(this.baseDir, sessionId), { recursive: true, force: true });
    return true;
  }

  /**
   * Push a markdown artifact. First push to an unseen session implicitly
   * creates it (session_title honored only at creation). Without artifact_id
   * a new artifact is appended; with an existing artifact_id it is replaced
   * in place (created_at preserved, updated_at bumped).
   */
  async pushMarkdown(input: PushMarkdownInput): Promise<PushResult> {
    return this.pushArtifact(input);
  }

  /** Push a mermaid diagram artifact (same session/replace semantics as markdown). */
  async pushMermaid(input: {
    session_id: string;
    title: string;
    code: string;
    artifact_id?: string;
    session_title?: string;
  }): Promise<PushResult> {
    return this.pushArtifact({ ...input, content: input.code, type: "mermaid" });
  }

  /**
   * Push a chart artifact. Same session/replace semantics as pushMarkdown;
   * the chart contract ({chart_type, data}) is stored as JSON.
   */
  async pushChart(input: PushChartInput): Promise<PushResult> {
    return this.pushArtifact({
      session_id: input.session_id,
      title: input.title,
      artifact_id: input.artifact_id,
      session_title: input.session_title,
      type: "chart",
      content: JSON.stringify({ chart_type: input.chart_type, data: input.data }),
    });
  }

  /**
   * Push a UI artifact (openui-lang program against the aurora component
   * library, lib/openuiLibrary.ts). Same session/replace semantics as
   * pushMarkdown; the program source itself is stored (ADR 0002: corpus
   * outlives any renderer). Validation happens in the tool handler before
   * this call.
   */
  async pushUi(input: {
    session_id: string;
    title: string;
    program: string;
    artifact_id?: string;
    session_title?: string;
    channel?: ChannelOptions;
  }): Promise<PushResult> {
    return this.pushArtifact({ ...input, content: input.program, type: "ui" });
  }

  /**
   * Push a Scene (ADR-0014): the module source is stored exactly as given.
   * The caller has already run `checkScene` on it. Same session/replace
   * semantics as pushMarkdown.
   */
  async pushScene(input: {
    session_id: string;
    title: string;
    code: string;
    description?: string;
    assets?: Record<string, string>;
    artifact_id?: string;
    session_title?: string;
  }): Promise<PushResult> {
    return this.pushArtifact({ ...input, content: input.code, type: "scene" });
  }

  private async pushArtifact(input: PushMarkdownInput): Promise<PushResult> {
    validateId(input.session_id);
    if (input.artifact_id !== undefined) validateId(input.artifact_id);

    const now = new Date().toISOString();
    const sDir = sessionDir(this.baseDir, input.session_id);
    const session = await this.ensureSession(input.session_id, input.session_title, now, input.channel);

    const aDir = join(sDir, "artifacts");
    await mkdir(aDir, { recursive: true });

    const artifactId = input.artifact_id ?? randomUUID();
    const dir = artifactDir(this.baseDir, input.session_id, artifactId);
    const existing = await this.getArtifactMeta(input.session_id, artifactId);
    // max(seq)+1 (not length+1) so ordering stays stable after future deletions
    // and concurrent pushes cannot derive the same seq from a mid-list count
    const seq = existing?.seq
      ?? Math.max(0, ...(await this.listArtifacts(input.session_id)).map((a) => a.seq)) + 1;
    const artifact: ArtifactMeta = {
      artifact_id: artifactId,
      type: input.type ?? "markdown",
      seq,
      title: input.title,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.assets && Object.keys(input.assets).length > 0 ? { assets: input.assets } : {}),
    };

    await mkdir(dir, { recursive: true });
    atomicWriteFileSync(join(dir, "meta.json"), JSON.stringify(artifact, null, 2));
    atomicWriteFileSync(join(dir, contentFile(artifact.type)), input.content);

    const pruned = await this.pruneChannel(input.session_id, now, artifactId);
    return { session, artifact, created: !existing, pruned };
  }
}

/** Text snapshot file name per artifact type; unknown types use content.md. */
function contentFile(type: string): string {
  if (type === "chart") return "content.json";
  return type === "scene" ? "content.js" : "content.md";
}

/**
 * The stored mime becomes the blob's content-type, so only the checked type is
 * kept, without parameters, and it must be media of the pushed kind, never a
 * document such as text/html. WebM audio is often typed video/webm.
 */
function checkedMediaMime(type: PushMediaInput["type"], mime: string): string {
  const checked = cleanMime(mime.split(";")[0]!);
  if (checked?.startsWith(`${type}/`) || (type === "audio" && checked === "video/webm")) return checked!;
  throw new MediaSourceError(`push_${type} needs ${type === "video" ? "a" : "an"} ${type}/* mime type, got "${mime}"`);
}

/** Read an asset's file from a path or URL. Unlike other media, a path is capped too (spec #149, D14). */
export async function readAssetSource(source: { path: string } | { url: string }, cap: number): Promise<Uint8Array> {
  const tooBig = (size: number) => new MediaSizeCapError(size, cap, "An asset is capped however it arrives.");
  if ("path" in source && isAbsolute(source.path)) {
    const { size } = Bun.file(source.path);
    if (size > cap) throw tooBig(size);
  }
  const { bytes } = await snapshotMedia(source, cap, tooBig);
  // A path is not capped by snapshotMedia, and the file may have grown since its size was read.
  if (bytes.byteLength > cap) throw tooBig(bytes.byteLength);
  return bytes;
}

/** Read source bytes per variant, enforcing the size cap on base64 and url. */
async function snapshotMedia(
  source: MediaSource,
  cap: number,
  tooBig = (size: number) => new MediaSizeCapError(size, cap)
): Promise<{ bytes: Uint8Array; mime: string }> {
  if ("path" in source) {
    if (!isAbsolute(source.path)) {
      throw new MediaSourceError("path source must be an absolute filesystem path");
    }
    const file = Bun.file(source.path);
    if (!(await file.exists())) {
      throw new MediaSourceError(`Source file not found: ${source.path}`);
    }
    return { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || "application/octet-stream" };
  }
  if ("base64" in source) {
    if (!source.mime) throw new MediaSourceError("base64 source requires a mime field");
    const bytes = Buffer.from(source.base64, "base64");
    if (bytes.byteLength > cap) throw tooBig(bytes.byteLength);
    return { bytes, mime: source.mime };
  }
  // url: fetched server-side, size-capped. content-length is checked first so
  // oversized files are rejected before download; the read is capped too since
  // content-length can be missing or lying.
  const res = await fetch(source.url);
  if (!res.ok) throw new MediaSourceError(`Fetching ${source.url} failed: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) throw tooBig(declared);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > cap) throw tooBig(buf.byteLength);
  return { bytes: buf, mime: res.headers.get("content-type")?.split(";")[0] || "application/octet-stream" };
}
