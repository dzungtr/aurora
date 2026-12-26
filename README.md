# aurora

A local-first MCP artifact-preview host for agents. aurora exposes an MCP server over Streamable HTTP so coding agents can push artifacts (markdown, charts, mermaid diagrams, images, videos) into an always-visible preview window. There is no file explorer — aurora serves its artifact store and nothing else (see [ADR 0007](docs/adr/0007-explorer-decommissioned-artifact-only-host.md)).

## Quick start

```sh
bun install
bun cli.ts              # serve on port 7634
bun cli.ts --port 8080
```

Run tests: `bun test`

### Docker

```sh
docker run -p 127.0.0.1:7634:7634 ghcr.io/dzungtr/aurora
# persist artifacts across container restarts:
docker run -p 127.0.0.1:7634:7634 \
  -v aurora-artifacts:/root/.local/share/aurora/artifacts \
  ghcr.io/dzungtr/aurora
```

The container publishes on `127.0.0.1` only — aurora's "localhost is the security boundary" guarantee is preserved at the publish step.

## Adding aurora as an MCP server

Aurora exposes MCP over **Streamable HTTP** at a fixed localhost URL (default `http://127.0.0.1:7634/mcp`). One running aurora instance serves all agents on the machine — install the URL once, per agent config. Artifacts are stored machine-globally (default `~/.local/share/aurora/artifacts`), the only state aurora keeps.

> **Security:** aurora has no authentication — the localhost bind *is* the security boundary. Never expose port 7634 to the network.

1. Start aurora and leave it running:

   ```sh
   bun cli.ts
   ```

2. Point your agent at the endpoint. Examples:

   **Claude Code** (`~/.claude.json` or `claude mcp add`):

   ```sh
   claude mcp add --transport http aurora http://127.0.0.1:7634/mcp
   ```

   **Cursor / generic config** (`.cursor/mcp.json` or similar):

   ```json
   {
     "mcpServers": {
       "aurora": {
         "url": "http://127.0.0.1:7634/mcp"
       }
     }
   }
   ```

   **Codex / clients that only speak stdio**: bridge with `mcp-remote`:

   ```json
   {
     "mcpServers": {
       "aurora": {
         "command": "npx",
         "args": ["-y", "mcp-remote", "http://127.0.0.1:7634/mcp"]
       }
     }
   }
   ```

3. Restart the agent. You should see aurora's tools listed.

### Uploading assets to a container

Aurora in a container cannot see your agent's files, so a `path` does not reach them. The agent calls `push_asset` without a `source` and gets an upload link, its expiry and a command to run on its own machine, with your file's path in place of `asset.glb`:

```sh
curl --fail-with-body -sS -T 'asset.glb' 'http://127.0.0.1:7634/upload/<token>'
```

The response gives the `artifact_id` and deep link, or why the file was refused (`--fail-with-body` needs curl 7.76 or later). A link expires after 10 minutes and works once; a refused upload does not use it up. At most 20 links wait at a time, and a restart drops them. The link starts with the same address as deep links (`publicUrl`, see below), so set that when agents reach aurora by another address. Anyone holding a link can use it, so treat it like a password.

### Sculta models

`push_asset` with `format: "sculta"` takes [Sculta](https://github.com/wrong-nebula/sculta) source (UTF-8, at most 256 KiB), by upload link, path or URL. Aurora builds it once, shows the built `.glb` and stores both, and `read_artifact` returns the source unchanged. All named parts are built together in strict mode, and `load()` of other files is not supported. One build runs at a time, in a process of its own that is killed after 10 seconds, or on Linux when it takes more than 1 GiB of memory. A failed build stores nothing and returns Sculta's error; for a `path` or `url` source, only its line number and kind are returned, since the rest can quote the file.

Aurora uses `sculta-3d`, which is **GPL-3.0-or-later**. A running aurora serves its licence text at `/licenses/sculta-3d`.

### Available tools

| Tool | Description |
| --- | --- |
| `push_markdown` | Render a markdown document in the preview |
| `push_mermaid` | Render a mermaid diagram |
| `push_scene` | Show a Three.js scene live, run sandboxed with no network; viewing needs Chrome or Edge 152+ (syntax and imports checked on push, not rendered). `assets` names up to 8 assets or images of the session (50 MiB in total) for the code to load; replacing one updates the scene |
| `render_scene` | Return stills of a stored scene or model, and its runtime errors, to the agent. Listed only when `AURORA_BROWSER_URL` is set |
| `push_chart` | Render an ECharts chart (typed contract — `chart_type` + data, not raw options) |
| `push_image` | Push an image artifact (path, base64, or URL — snapshotted into aurora's store) |
| `push_video` | Push a video artifact (same snapshot semantics) |
| `push_asset` | Store a 3D model (`glb`, `stl`, `obj`, `ply`), [Sculta source](#sculta-models) or lighting file (`hdr`) from a path or URL, or through an [upload link](#uploading-assets-to-a-container), at most 50 MiB. A model opens in 3D (Chrome or Edge 152+); an `hdr` shows as a file |
| `list_sessions` | List sessions, most recent activity first, paginated (`offset`, `limit`, plus `total`) |
| `list_artifacts` | List a session's artifacts with type, mime, and size — decide what is readable before reading |
| `read_artifact` | Read one artifact, mapped by type: markdown full text; mermaid/chart/ui/scene capped at 256 KiB with `offset` continuation, a scene's assets in a second block; image as an MCP image block (≤4 MiB); audio/video as an unsupported-type message with the deep link; asset as facts about it, never the file, and a Sculta model as its source first |

All artifacts are **immutable snapshots** copied into `~/.local/share/aurora/artifacts` at receipt time — the original source may disappear without breaking the preview (see [ADR 0002](docs/adr/0002-immutable-snapshot-artifact-store.md)).

### Configuration

| Env / arg | Default | Notes |
| --- | --- | --- |
| `--port` | `7634` | HTTP + MCP port |
| `AURORA_HOST` | `127.0.0.1` | Bind address (container images set `0.0.0.0`) |
| `AURORA_BROWSER_URL` | unset | `http://` address of a headless Chromium 152+ debugging port; enables `render_scene` (see below). Read once at startup |
| `AURORA_EMBEDDING_URL` | unset | Base URL of an OpenAI-compatible embeddings endpoint, including the version path (aurora appends `/embeddings`). Embedding is off unless this and `AURORA_EMBEDDING_MODEL` are both set |
| `AURORA_EMBEDDING_MODEL` | unset | Embedding model name sent to that endpoint |
| `AURORA_EMBEDDING_API_KEY` | unset | Optional; sent as a bearer token when set |
| `AURORA_EMBEDDING_IMAGES` | off | `true` enables image embedding (see below); any other value is off. The embedding model must be multimodal |

#### Scene rendering

With `AURORA_BROWSER_URL` set, agents get `render_scene`: stills of a scene at up to six times, plus runtime errors. It also renders a model asset (not an `hdr`) in the built-in viewer, and gives a scene the assets it declares. `camera` picks the scene's own view (default), a fitted `front`, `side` or `top` view, or an exact `position` and `target`. Each call ends within 20 seconds, one render runs at a time, and stills are not stored. Aurora hands the scene files to the browser over the debugging connection, so the browser needs no route to aurora or the internet.

The Compose file has the browser as an optional service:

```sh
AURORA_BROWSER_URL=http://browser-proxy:9222 docker compose --profile render up -d
```

The browser runs agent-written code, and neither its debugging port nor aurora's API has **authentication**. So its only network is a private `internal` one that aurora is not on, and aurora reaches it through `browser-proxy`, which forwards to the debugging port and nothing else. Never publish that port, and give the container no secrets and no artifact volume. A browser of your own must be Chromium 152 or later, and should likewise be unable to open connections to aurora. The Compose browser image runs Chrome with `--no-sandbox`, so it relies on this network isolation; keep it in place.

#### Semantic search

Search always works from keywords. Setting the embedding variables adds semantic matching: aurora embeds artifact text in the background after each push and during **Reindex**, and `search_artifacts` and the search route then merge keyword and vector results (`mode: "hybrid"`). If the endpoint is not configured, is unreachable or slower than 3 seconds, or nothing is embedded yet, search answers from keywords and says why. A failed embed is not retried by itself; click **Reindex** on the session list to retry it, and after changing `AURORA_EMBEDDING_MODEL` to re-embed everything.

**Privacy:** with embedding configured, artifact text is sent to the endpoint you choose. Nothing is sent when the variables are unset. The variables are read once at startup, and are separate from `OPENROUTER_API_KEY` on purpose, so enabling image generation never sends artifact text anywhere.

**Image search:** with `AURORA_EMBEDDING_IMAGES=true`, each image artifact of at most **4 MiB** is also embedded from its bytes, so a text query can find an image by what it shows. The same model embeds text, queries and images, so it must accept image input (for example `google/gemini-embedding-2-preview` on OpenRouter; a text-only model answers an error and the image stays pending). **Image bytes are sent to the embedding endpoint**, inline as a base64 data URL, one image per request. Images over 4 MiB, and every image while the flag is off, are searchable by title only and send nothing. A failed image embed is not retried by itself; **Reindex** retries it and embeds only the images that are missing or were made by another model. Image input is verified against OpenRouter; it is not verified on Ollama.

```sh
# Ollama on the host, aurora in a container
AURORA_EMBEDDING_URL=http://host.docker.internal:11434/v1
AURORA_EMBEDDING_MODEL=bge-m3

# OpenRouter
AURORA_EMBEDDING_URL=https://openrouter.ai/api/v1
AURORA_EMBEDDING_MODEL=google/gemini-embedding-2-preview
AURORA_EMBEDDING_API_KEY=sk-or-...
```

Deep links returned by MCP tools use the canonical `/s/<session_id>` form (ADR-0007) and are prefixed with, in order of precedence: `publicUrl` from the generation config (`~/.config/aurora/generation.json`, e.g. a remote ingress URL), then `http://127.0.0.1:<port>`.

## Docs

- [ADR 0007 — Explorer decommissioned, artifact-only host](docs/adr/0007-explorer-decommissioned-artifact-only-host.md)
- [ADR 0002 — Immutable artifact snapshots](docs/adr/0002-immutable-snapshot-artifact-store.md)
- [ADR 0003 — Typed artifact contracts](docs/adr/0003-typed-artifact-contracts.md)
