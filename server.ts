import indexHtml from "./index.html";
import { join } from "node:path";
import { homedir } from "node:os";
import { ArtifactStore, DEFAULT_MEDIA_SIZE_CAP, InvalidArtifactIdError } from "./lib/artifactStore";
import { LiveBus } from "./lib/liveBus";
import { handleMcpRequest, type GenerationOptions } from "./lib/mcpSurface";
import { loadPublicUrl } from "./lib/whitelist";
import { OpenRouterClient, priceHintForEntry, videoPriceHintForEntry } from "./lib/openrouter";
import {
  SESSION_ROUTE_PREFIX,
  FEED_ROUTE_PREFIX,
  SCENE_PAGE_PATH,
  SCENE_LIB_PREFIX,
  SCENE_MODULE_PREFIX,
  SCENE_ASSET_PREFIX,
  sceneAssetPath,
  UPLOAD_PREFIX,
  SCENE_PROBE_TARGET_PATH,
  SCENE_PROBE_REDIRECT_PATH,
} from "./lib/routePaths";
import {
  SCENE_CONNECTION_ALLOWLIST,
  scenePageHeaders,
  SCENE_REFUSAL_HTML,
  sceneOrigin,
  scenePageHtml,
  sceneProbeResponse,
} from "./lib/scenePage";
import { canRunScenes } from "./lib/sceneBrowser";
import { isModelFormat } from "./lib/assetCheck";
import { createAssetUpload } from "./lib/assetUpload";
import { PendingUploads, type UploadLinks } from "./lib/pendingUploads";
import { MODEL_ASSET_NAME, modelViewerSource } from "./lib/modelViewerSource";
import { threeLibraryFile } from "./lib/threeLibrary";
import { createSceneRenderer, loadBrowserUrl, type SceneRenderer } from "./lib/sceneRenderer";
import { cleanMime } from "./lib/mediaMime";
import { isAllowedOrigin, mintSceneToken, verifySceneToken } from "./lib/sceneAccess";
import { JobRegistry } from "./lib/jobRegistry";
import { VideoJobService } from "./lib/videoGeneration";
import { SearchIndex, searchIndexPath } from "./lib/searchIndex";
import { Indexer } from "./lib/indexer";
import { EmbeddingClient, loadEmbeddingConfig, type EmbeddingConfig } from "./lib/embeddingClient";
import { ArtifactSearch, MAX_SEARCH_LIMIT, SEARCH_TYPES, type SearchType } from "./lib/artifactSearch";
import { validateId } from "./lib/artifactStore";

function errorResponse(status: number, message: string) {
  return Response.json({ error: message }, { status });
}

function handleError(err: unknown) {
  if (err instanceof InvalidArtifactIdError) return errorResponse(404, "Not found");
  if ((err as any)?.code === "ENOENT") return errorResponse(404, "Not found");
  console.error(err);
  return errorResponse(500, "Internal server error");
}

/**
 * Pushed bytes can be a document (SVG, or HTML stored by an older version), so
 * nothing in a blob may run or reach out. A video or audio blob opened directly
 * has to fetch itself, which needs media-src and its own origin; `sandbox`
 * without allow-scripts still runs no script.
 */
function blobCsp(storedMime: string): string {
  // The whole stored value, so anything else in it keeps the strict sandbox.
  const sandbox = /^(audio|video)\//.test(cleanMime(storedMime) ?? "") ? "sandbox allow-same-origin" : "sandbox";
  return `default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; ${sandbox}`;
}

/**
 * The scene page's policy names the origin it was asked for by. The configured
 * public URL is named too, for a proxy that rewrites the Host header.
 */
function pageHeaders(req: Request): Record<string, string> {
  const own = sceneOrigin(new URL(req.url).protocol, req.headers.get("host"));
  const publicUrl = loadPublicUrl();
  const configured = publicUrl && URL.canParse(publicUrl) ? new URL(publicUrl) : null;
  const known = configured ? sceneOrigin(configured.protocol, configured.host) : null;
  return scenePageHeaders([own, known].filter((origin) => origin !== null));
}

/**
 * What the scene page must load for a module (spec #149, H2): a scene the assets
 * it declares, a model asset's viewer that one asset. A declared asset that is
 * gone keeps its URL, which answers 404, so that the page can name it.
 */
async function moduleAssets(store: ArtifactStore, modulePath: string): Promise<Record<string, string> | undefined> {
  const [sid = "", aid = ""] = modulePath.slice(SCENE_MODULE_PREFIX.length + 1).split("/");
  try {
    const meta = await store.getArtifactMeta(sid, aid);
    if (meta?.type === "scene" && meta.assets) {
      const urls = Object.entries(meta.assets).map(async ([name, id]) => {
        const version = (await store.getArtifactMeta(sid, id))?.updated_at ?? "gone";
        return [name, tokened(sceneAssetPath(sid, id, version))];
      });
      return Object.fromEntries(await Promise.all(urls));
    }
    if (meta?.type !== "asset" || !isModelFormat(meta.format)) return undefined;
    return { [MODEL_ASSET_NAME]: tokened(sceneAssetPath(sid, aid, meta.updated_at)) };
  } catch {
    return undefined; // an id the store refuses names nothing
  }
}

/** A scene file's URL with the token that lets the scene page read it. */
function tokened(path: string): string {
  return `${path}&token=${mintSceneToken(path.split("?")[0]!)}`;
}

/** A module path the scene page may be given a token for. */
const SCENE_MODULE_PATH = new RegExp(`^${SCENE_MODULE_PREFIX}/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`);

/** The sandboxed scene page has no origin, so the scripts it loads need CORS. */
function sceneScript(source: string, allowOrigin: "*" | "null", cacheControl: string) {
  return new Response(source, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "access-control-allow-origin": allowOrigin,
      "cache-control": cacheControl,
    },
  });
}

const runsScenes = (req: Request) => canRunScenes(req.headers.get("user-agent"), req.headers.get("sec-ch-ua"));

export interface ServerOptions {
  /** Base directory for artifact storage (default ~/.local/share/aurora/artifacts) */
  artifactsDir?: string;
  /** Size cap for base64/url media pushes (default 50 MiB) */
  mediaSizeCap?: number;
  /**
   * Generation config injection point (tests point baseUrl at a fake
   * OpenRouter). Defaults to OPENROUTER_API_KEY from the environment, read
   * once at server start; when absent, generation tools are not registered.
   */
  generation?: GenerationOptions;
  /**
   * Embedding config injection point (tests point `url` at a fake endpoint).
   * `null` turns embedding off. Left out, it is read once from the
   * AURORA_EMBEDDING_* environment variables; embedding is off unless both
   * AURORA_EMBEDDING_URL and AURORA_EMBEDDING_MODEL are set. It never keys off
   * OPENROUTER_API_KEY.
   */
  embedding?: EmbeddingConfig | null;
  /**
   * Scene renderer injection point (tests pass a fake). `null` turns rendering
   * off. Left out, AURORA_BROWSER_URL is read once; without it render_scene is
   * not registered.
   */
  sceneRenderer?: SceneRenderer | null;
  /** Upload link injection point (tests control its clock and limit). */
  pendingUploads?: UploadLinks;
}

/**
 * Best-effort startup catalog fetch: enriches the shared catalog map with
 * price hints for tool descriptions. Offline or unreachable → static notes
 * only; never a startup failure.
 */
function startCatalogRefresh(generation: GenerationOptions): void {
  const client = new OpenRouterClient({ apiKey: generation.apiKey, baseUrl: generation.baseUrl });
  void (async () => {
    try {
      const entries = await client.fetchModelCatalog();
      const catalog = (generation.catalog ??= new Map());
      for (const entry of entries) {
        const hint = priceHintForEntry(entry);
        if (hint) catalog.set(entry.id, { priceHint: hint });
      }
    } catch (err) {
      console.error("generation catalog fetch unavailable; using static notes:", err);
    }
    try {
      // Video models carry per-second pricing in a dedicated catalog endpoint.
      const videoEntries = await client.fetchVideoModelCatalog();
      const catalog = (generation.catalog ??= new Map());
      for (const entry of videoEntries) {
        const hint = videoPriceHintForEntry(entry);
        if (hint) catalog.set(entry.id, { priceHint: hint });
      }
    } catch (err) {
      console.error("video catalog fetch unavailable; using static notes:", err);
    }
  })();
}

/**
 * Boot the async video job infrastructure: SQLite registry (injectable path),
 * poller service, and recovery of pending jobs from a previous run so
 * already-billed jobs still land after a restart (ADR-0004).
 */
function startVideoJobService(generation: GenerationOptions, store: ArtifactStore, liveBus: LiveBus): void {
  try {
    const client = new OpenRouterClient({ apiKey: generation.apiKey, baseUrl: generation.baseUrl });
    const registry = new JobRegistry(generation.dbPath ?? join(homedir(), ".local/share/aurora/generations.db"));
    const service = new VideoJobService({
      client,
      registry,
      store,
      liveBus,
      pollIntervalMs: generation.pollIntervalMs,
      ceilingMs: generation.jobCeilingMs,
      log: (m) => console.error(`video job service: ${m}`),
    });
    generation.videoService = service;
    // Same registry, exposed for check_generation's job lookups and for
    // create_image to record its inline-completed jobs.
    generation.jobRegistry = registry;
    service.recoverPending();
  } catch (err) {
    // An unusable registry (unwritable data dir) disables create_video only;
    // synchronous generation tools keep working.
    console.error("video job registry unavailable; create_video disabled:", err);
  }
}

/**
 * Resolve the base URL used in preview deep links returned by MCP tools.
 *
 * Precedence:
 * 1. publicUrl from the generation config (~/.config/aurora/generation.json),
 *    re-read per request (e.g. a remote ingress).
 * 2. Fallback to loopback with the external (published) port.
 */
export function resolvePublicBaseUrl(externalPort: number, publicUrl?: string): string {
  if (publicUrl) return publicUrl.replace(/\/+$/, "");
  return `http://127.0.0.1:${externalPort}`;
}

/**
 * Boot the search stack (ADR-0013): the Search index file inside the artifacts
 * directory, the indexer subscribed to the live bus, and the search service.
 * Process-level singletons — the MCP surface is stateless and builds a server
 * per request, so these are injected into it. An unusable index disables
 * search only; pushes and reads never depend on it.
 */
function startSearch(store: ArtifactStore, liveBus: LiveBus, embeddingConfig: EmbeddingConfig | null) {
  try {
    const index = new SearchIndex(searchIndexPath(store.baseDir));
    const embedding = embeddingConfig === null ? null : new EmbeddingClient(embeddingConfig);
    const indexer = new Indexer({ store, index, embedding });
    indexer.start(liveBus);
    return { index, indexer, search: new ArtifactSearch({ index, store, embedding }) };
  } catch (err) {
    console.error("search index unavailable; search disabled:", err);
    return undefined;
  }
}

export function createServer(port: number, options: ServerOptions = {}) {
  const artifactStore = new ArtifactStore(options.artifactsDir ?? join(homedir(), ".local/share/aurora/artifacts"));
  const liveBus = new LiveBus();
  const embeddingConfig = options.embedding === undefined ? loadEmbeddingConfig(process.env) : options.embedding;
  const searchStack = startSearch(artifactStore, liveBus, embeddingConfig);
  let generation: GenerationOptions | undefined = options.generation;
  if (generation === undefined && process.env.OPENROUTER_API_KEY) {
    generation = { apiKey: process.env.OPENROUTER_API_KEY, baseUrl: "https://openrouter.ai/api/v1" };
  }
  if (generation) {
    startCatalogRefresh(generation);
    startVideoJobService(generation, artifactStore, liveBus);
  }
  const browserUrl = options.sceneRenderer === undefined ? loadBrowserUrl(process.env) : undefined;
  // One per process: it queues renders, and the MCP surface is rebuilt per request.
  const renderScene = options.sceneRenderer ?? (browserUrl ? createSceneRenderer(browserUrl) : undefined);
  // One per process too: a link made by one MCP request is used by a later upload.
  const uploads = options.pendingUploads ?? new PendingUploads();
  const receiveUpload = createAssetUpload(artifactStore, uploads, options.mediaSizeCap ?? DEFAULT_MEDIA_SIZE_CAP, liveBus);
  const externalPort = process.env.AURORA_PUBLIC_PORT ? Number(process.env.AURORA_PUBLIC_PORT) : port;
  const httpServer = Bun.serve({
    port,
    // Defaults to loopback-only, matching aurora's "binds to localhost only"
    // guarantee. Containers need this overridden to 0.0.0.0 — Docker's port
    // publishing forwards to the container's external interface, which a
    // loopback-only bind never receives traffic on (see Dockerfile).
    hostname: process.env.AURORA_HOST ?? "127.0.0.1",
    development: process.env.NODE_ENV !== "production",
    routes: {
      "/": indexHtml,
      // SPA deep links for the artifact browser (path shape from routePaths):
      [SESSION_ROUTE_PREFIX]: indexHtml,
      [`${SESSION_ROUTE_PREFIX}/:sid`]: indexHtml,
      [`${SESSION_ROUTE_PREFIX}/:sid/:aid`]: indexHtml,
      // SPA deep links for the Feed (spec #98 M3).
      [FEED_ROUTE_PREFIX]: indexHtml,
      [`${FEED_ROUTE_PREFIX}/:sid`]: indexHtml,
      [`${FEED_ROUTE_PREFIX}/:sid/:aid`]: indexHtml,
      [SCENE_PAGE_PATH]: {
        async GET(req) {
          const headers = pageHeaders(req);
          if (!runsScenes(req)) return new Response(SCENE_REFUSAL_HTML, { headers });
          const modulePath = new URL(req.url).searchParams.get("module")?.split("?")[0] ?? "";
          if (!SCENE_MODULE_PATH.test(modulePath)) return new Response(scenePageHtml(), { headers });
          const assets = await moduleAssets(artifactStore, modulePath);
          return new Response(scenePageHtml(mintSceneToken(modulePath), assets), { headers });
        },
      },
      [SCENE_PROBE_TARGET_PATH]: { GET: () => sceneProbeResponse(SCENE_PROBE_TARGET_PATH)! },
      [SCENE_PROBE_REDIRECT_PATH]: { GET: () => sceneProbeResponse(SCENE_PROBE_REDIRECT_PATH)! },
      [`${SCENE_LIB_PREFIX}*`]: {
        GET(req) {
          const source = threeLibraryFile(new URL(req.url).pathname.slice(SCENE_LIB_PREFIX.length));
          // Revalidated every time, so a Three.js upgrade never mixes versions.
          return source === null ? errorResponse(404, "Not found") : sceneScript(source, "*", "no-cache");
        },
      },
      [`${SCENE_MODULE_PREFIX}/:sid/:aid`]: {
        async GET(req) {
          const { sid, aid } = (req as any).params ?? {};
          const url = new URL(req.url);
          if (!runsScenes(req) || !verifySceneToken(url.pathname, url.searchParams.get("token"))) {
            return errorResponse(403, "Forbidden");
          }
          try {
            const artifact = await artifactStore.getArtifact(sid, aid);
            if (artifact?.meta.type === "scene") return sceneScript(artifact.content, "null", "no-store");
            const { format, up } = artifact?.meta ?? {};
            if (artifact?.meta.type !== "asset" || !isModelFormat(format)) return errorResponse(404, "Not found");
            return sceneScript(modelViewerSource(format, up ?? "y"), "null", "no-store");
          } catch (err) {
            return handleError(err);
          }
        },
      },
      [`${SCENE_ASSET_PREFIX}/:sid/:aid`]: {
        async GET(req) {
          const { sid, aid } = (req as any).params ?? {};
          const url = new URL(req.url);
          if (!runsScenes(req) || !verifySceneToken(url.pathname, url.searchParams.get("token"))) {
            return errorResponse(403, "Forbidden");
          }
          try {
            const file = await artifactStore.sceneAsset(sid, aid);
            // Readable by the origin-less scene page, so that it can name what is gone.
            if (!file) {
              return Response.json({ error: "Not found" }, { status: 404, headers: { "access-control-allow-origin": "null" } });
            }
            return new Response(new Uint8Array(file.bytes), {
              headers: {
                "content-type": file.mime,
                "access-control-allow-origin": "null",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                // A scene frame may navigate here (ADR-0014).
                "content-security-policy": "default-src 'none'; sandbox",
                "connection-allowlist": SCENE_CONNECTION_ALLOWLIST,
              },
            });
          } catch (err) {
            return handleError(err);
          }
        },
      },
      [`${UPLOAD_PREFIX}/:token`]: {
        PUT(req) {
          const { token } = (req as any).params ?? {};
          return receiveUpload(req, token, resolvePublicBaseUrl(externalPort, loadPublicUrl()));
        },
      },
      "/mcp": {
        async POST(req) {
          try {
            return await handleMcpRequest(req, artifactStore, resolvePublicBaseUrl(externalPort, loadPublicUrl()), uploads, options.mediaSizeCap, liveBus, generation, searchStack?.search, renderScene);
          } catch (err) {
            console.error(err);
            return errorResponse(500, "MCP handler error");
          }
        },
        async GET() {
          return errorResponse(405, "SSE streaming not supported in stateless mode");
        },
        async DELETE() {
          return errorResponse(405, "No sessions in stateless mode");
        },
      },
      "/api/preview/sessions/:sid": {
        async DELETE(req) {
          const { sid } = (req as any).params ?? {};
          try {
            const deleted = await artifactStore.deleteSession(sid);
            if (!deleted) return errorResponse(404, "Not found");
            try {
              searchStack?.index.removeSession(sid);
            } catch (err) {
              // The index is derived data: its failure never undoes a successful delete.
              console.error(`search index cleanup failed for session ${sid}:`, err);
            }
            return Response.json({ ok: true });
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/sessions/:sid/artifacts/:aid/blob": {
        // Media snapshot serving. Range support (206) is implemented manually
        // so video seeking works; Bun routes don't apply Range to Blob parts.
        async GET(req) {
          const { sid, aid } = (req as any).params ?? {};
          try {
            const p = await artifactStore.blobPath(sid, aid);
            if (!p) return errorResponse(404, "Not found");
            const meta = await artifactStore.getArtifactMeta(sid, aid);
            const file = Bun.file(p);
            const size = file.size;
            const range = req.headers.get("range");
            const stored = meta?.mime ?? "application/octet-stream";
            const baseHeaders: Record<string, string> = {
              // Blobs stored by older versions may carry more than one type.
              "content-type": cleanMime(stored.split(";")[0]!) ?? "application/octet-stream",
              "accept-ranges": "bytes",
              // A scene frame may navigate here (ADR-0014).
              "content-security-policy": blobCsp(stored),
              "connection-allowlist": SCENE_CONNECTION_ALLOWLIST,
              "x-content-type-options": "nosniff",
            };
            const m = range?.match(/^bytes=(\d*)-(\d*)$/);
            if (m && (m[1] !== "" || m[2] !== "")) {
              let start = m[1] === "" ? null : Number(m[1]);
              let end = m[2] === "" ? null : Number(m[2]);
              if (start === null) {
                // suffix range: last N bytes
                start = Math.max(0, size - (end ?? 0));
                end = size - 1;
              } else if (end === null || end >= size) {
                end = size - 1;
              }
              if (start >= size || start > end) {
                return new Response(null, {
                  status: 416,
                  headers: { ...baseHeaders, "content-range": `bytes */${size}` },
                });
              }
              return new Response(file.slice(start, end + 1), {
                status: 206,
                headers: {
                  ...baseHeaders,
                  "content-range": `bytes ${start}-${end}/${size}`,
                  "content-length": String(end - start + 1),
                },
              });
            }
            return new Response(file, { headers: baseHeaders });
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/sessions/:sid/artifacts/:aid": {
        async GET(req) {
          const { sid, aid } = (req as any).params ?? {};
          try {
            const artifact = await artifactStore.getArtifact(sid, aid);
            if (!artifact) return errorResponse(404, "Not found");
            // Scene source reaches a browser only through the gated module URL.
            const content = artifact.meta.type === "scene" ? "" : artifact.content;
            return Response.json({ session_id: sid, ...artifact, content });
          } catch (err) {
            return handleError(err);
          }
        },
        async DELETE(req) {
          const { sid, aid } = (req as any).params ?? {};
          try {
            validateId(sid);
            const used = (await artifactStore.scenesUsing(sid, aid)).length > 0;
            const deleted = await artifactStore.deleteArtifact(sid, aid);
            if (!deleted) return errorResponse(404, "Not found");
            // The delete never waits on the indexer queue, which can be parked on an
            // embedding call. Drop the entry now; the queued re-sync then settles
            // any index write that was already in flight for this artifact.
            try {
              searchStack?.index.removeArtifact(sid, aid);
            } catch (err) {
              // The index is derived data: its failure never undoes a successful delete.
              console.error(`search index cleanup failed for ${sid}/${aid}:`, err);
            }
            void searchStack?.indexer.indexArtifact(sid, aid);
            // Open scenes that use it reload, and then name what is missing.
            if (used) liveBus.broadcast({ event: "updated", session_id: sid, artifact_id: aid, deleted: true });
            return Response.json({ ok: true });
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/sessions/:sid/artifacts": {
        async GET(req) {
          const { sid } = (req as any).params ?? {};
          try {
            const session = await artifactStore.getSession(sid);
            if (!session) return errorResponse(404, "Not found");
            return Response.json(await artifactStore.listArtifacts(sid));
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/search": {
        async GET(req) {
          if (!searchStack) return errorResponse(503, "Search unavailable");
          const params = new URL(req.url).searchParams;
          const q = params.get("q")?.trim() ?? "";
          if (q.length === 0) return errorResponse(400, "q is required");
          const type = params.get("type") ?? undefined;
          if (type !== undefined && !(SEARCH_TYPES as readonly string[]).includes(type)) {
            return errorResponse(400, `type must be one of ${SEARCH_TYPES.join(", ")}`);
          }
          const limitParam = params.get("limit");
          const limit = limitParam === null ? undefined : Number(limitParam);
          if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_SEARCH_LIMIT)) {
            return errorResponse(400, `limit must be an integer from 1 to ${MAX_SEARCH_LIMIT}`);
          }
          const session = params.get("session") ?? undefined;
          try {
            if (session !== undefined) {
              validateId(session);
              if (!(await artifactStore.getSession(session))) return errorResponse(404, "Not found");
            }
            return Response.json(
              await searchStack.search.search({ query: q, session_id: session, type: type as SearchType | undefined, limit })
            );
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/index": {
        async GET() {
          if (!searchStack) return errorResponse(503, "Search unavailable");
          try {
            return Response.json(await searchStack.indexer.status());
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/index/reindex": {
        async POST() {
          if (!searchStack) return errorResponse(503, "Search unavailable");
          try {
            return Response.json(await searchStack.indexer.reindex(), { status: 202 });
          } catch (err) {
            return handleError(err);
          }
        },
      },
      "/api/preview/sessions": {
        async GET() {
          try {
            const sessions = await artifactStore.listSessions();
            const withCounts = await Promise.all(
              sessions.map(async (s) => ({
                ...s,
                artifact_count: (await artifactStore.listArtifacts(s.session_id)).length,
              }))
            );
            return Response.json(withCounts);
          } catch (err) {
            return handleError(err);
          }
        },
      },
    },
    websocket: liveBus.websocket,
    fetch(req, server) {
      if (new URL(req.url).pathname === "/ws") {
        // Events name sessions and artifacts, so no foreign page may listen.
        if (!isAllowedOrigin(req.headers.get("origin"), req.headers.get("host"), loadPublicUrl())) {
          return errorResponse(403, "Forbidden origin");
        }
        // Thin live-update channel; clients refetch artifact content over HTTP.
        server.upgrade(req);
        return;
      }
      return errorResponse(404, "Not found");
    },
    error(err) {
      console.error(err);
      return errorResponse(500, "Internal server error");
    },
  });
  // Test hook: the indexer (`indexer.idle()` resolves when queued indexing has
  // finished) and the index, for assertions on derived state.
  return Object.assign(httpServer, { indexer: searchStack?.indexer, searchIndex: searchStack?.index });
}
