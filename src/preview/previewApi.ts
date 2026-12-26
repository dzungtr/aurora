// HTTP client for the artifact browser (/s routes + artifact read API).
// Mirrors the ArtifactStore shapes served by server.ts; UI logic stays here,
// the server stays storage-shaped.
import { SESSION_ROUTE_PREFIX, FEED_ROUTE_PREFIX, sessionPath, artifactPath } from "../../lib/routePaths";

export interface SessionMeta {
  session_id: string;
  title: string;
  created_at: string;
  last_activity: string;
  kind?: "channel";
  retention_days?: number;
}

export interface SessionWithCount extends SessionMeta {
  artifact_count: number;
}

export interface ArtifactMeta {
  artifact_id: string;
  seq: number;
  type: string;
  title: string;
  created_at: string;
  updated_at: string;
  /** audio artifacts: optional transcript (lyrics, narration text) */
  transcript?: string;
  /** asset artifacts: the stored file's format and size in bytes */
  format?: string;
  size?: number;
  /** scene artifacts: the artifacts the scene loads, name to artifact_id */
  assets?: Record<string, string>;
}

export interface Artifact extends ArtifactMeta {
  session_id: string;
  content: string;
}

/** Search index status (GET /api/preview/index); mirrors the server's IndexStatus. */
export interface IndexStatus {
  state: "idle" | "running";
  total: number;
  indexed: number;
  embedded: number;
  pending: number;
  model: string | null;
  images: boolean;
  last_error: string | null;
}

/** One search hit; the client builds the stack-view URL from session_id and artifact_id. */
export interface SearchHit {
  session_id: string;
  session_title: string;
  artifact_id: string;
  type: string;
  title: string;
  updated_at: string;
  snippet: string;
}

/** Response of GET /api/preview/search (`reason` only when mode is "keyword"). */
export interface SearchResponse {
  mode: "hybrid" | "keyword";
  reason?: string;
  total: number;
  hits: SearchHit[];
}

async function handle<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error ?? `Request failed: ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const previewApi = {
  async listSessions(): Promise<SessionWithCount[]> {
    return handle(await fetch("/api/preview/sessions"));
  },

  async getIndexStatus(): Promise<IndexStatus> {
    return handle(await fetch("/api/preview/index"));
  },

  /** Start a Reindex (a no-op while one is running); resolves with the status. */
  async reindex(): Promise<IndexStatus> {
    return handle(await fetch("/api/preview/index/reindex", { method: "POST" }));
  },

  async listArtifacts(sessionId: string): Promise<ArtifactMeta[]> {
    return handle(await fetch(`/api/preview/sessions/${encodeURIComponent(sessionId)}/artifacts`));
  },

  async getArtifact(sessionId: string, artifactId: string): Promise<Artifact> {
    // Server shape: { session_id, meta, content } — flatten meta for the UI.
    const raw = await handle<{ session_id: string; meta: ArtifactMeta; content: string }>(
      await fetch(`/api/preview/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`)
    );
    return { ...raw.meta, session_id: raw.session_id, content: raw.content };
  },

  /** Search artifacts; `session` limits the search to one session. */
  async search(q: string, session?: string): Promise<SearchResponse> {
    const params = new URLSearchParams({ q });
    if (session !== undefined) params.set("session", session);
    return handle(await fetch(`/api/preview/search?${params}`));
  },

  /** Delete one artifact from a session (the session itself stays). */
  async deleteArtifact(sessionId: string, artifactId: string): Promise<void> {
    const res = await fetch(
      `/api/preview/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`,
      { method: "DELETE" }
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body.error ?? `Request failed: ${res.status}`);
    }
  },

  /** Delete a session and all its artifacts from the store. */
  async deleteSession(sessionId: string): Promise<void> {
    const res = await fetch(`/api/preview/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body.error ?? `Request failed: ${res.status}`);
    }
  },
};

/** The artifact the user lands on when the deep link omits the id (latest = highest seq). */
export function latestOf(artifacts: ArtifactMeta[]): ArtifactMeta | null {
  if (artifacts.length === 0) return null;
  return artifacts.reduce((a, b) => (b.seq > a.seq ? b : a));
}

/** Parse the SPA path (root or /s/...) into { sid, aid }; null when unmatched. */
export function parsePreviewPath(pathname: string): { sid?: string; aid?: string } | null {
  if (pathname === "/" || pathname === SESSION_ROUTE_PREFIX || pathname === `${SESSION_ROUTE_PREFIX}/`) return {};
  const re = new RegExp(`^${SESSION_ROUTE_PREFIX}/([^/]+)(?:/([^/]+))?/?$`);
  const m = pathname.match(re);
  if (!m) return null;
  try {
    return {
      sid: m[1] ? decodeURIComponent(m[1]) : undefined,
      aid: m[2] ? decodeURIComponent(m[2]) : undefined,
    };
  } catch {
    return { sid: undefined, aid: undefined };
  }
}

/** Parse a Feed path (Feed route shapes from routePaths) into { sid, aid }; null when not a Feed path. */
export function parseFeedPath(pathname: string): { sid?: string; aid?: string } | null {
  if (pathname === FEED_ROUTE_PREFIX || pathname === `${FEED_ROUTE_PREFIX}/`) return {};
  const m = pathname.match(new RegExp(`^${FEED_ROUTE_PREFIX}/([^/]+)(?:/([^/]+))?/?$`));
  if (!m) return null;
  try {
    return {
      sid: m[1] ? decodeURIComponent(m[1]) : undefined,
      aid: m[2] ? decodeURIComponent(m[2]) : undefined,
    };
  } catch {
    return { sid: undefined, aid: undefined };
  }
}

export function previewUrl(sid: string, aid?: string): string {
  return aid ? artifactPath(sid, aid) : sessionPath(sid);
}

/** Client-side navigation: pushState (or replaceState) + notify subscribers (App's router). */
export function navigate(path: string, opts?: { replace?: boolean }): void {
  if (opts?.replace) window.history.replaceState({}, "", path);
  else window.history.pushState({}, "", path);
  window.dispatchEvent(new Event("aurora:navigate"));
}

/** Subscribe to route changes (popstate and in-app navigate). */
export function onRouteChange(fn: () => void): () => void {
  window.addEventListener("popstate", fn);
  window.addEventListener("aurora:navigate", fn);
  return () => {
    window.removeEventListener("popstate", fn);
    window.removeEventListener("aurora:navigate", fn);
  };
}
