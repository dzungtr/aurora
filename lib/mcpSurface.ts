import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { ArtifactMeta, ArtifactStore, ChannelOptions, MediaSource, PushResult } from "./artifactStore";
import { DEFAULT_MEDIA_SIZE_CAP, readAssetSource } from "./artifactStore";
import { PUSH_FORMATS, storeAsset } from "./assetPush";
import { SCULTA_BUILD_LIMIT_MS, SCULTA_SOURCE_CAP } from "./scultaBuilder";
import { SCULTA_REBUILD_COMMAND } from "./scultaRebuild";
import type { UploadLinks } from "./pendingUploads";
import {
  mapArtifactToContent,
  READ_ARTIFACT_TYPE_TABLE,
  type ArtifactReadPayload,
} from "./artifactReads";
import { artifactPath, sessionPath, UPLOAD_PREFIX } from "./routePaths";
import { artifactEvent, type LiveBus } from "./liveBus";
import { CHART_TYPES, chartContractError, chartPushSchema } from "./chartContract";
import {
  formatUiProgramErrors,
  generateUiToolDescription,
  PUSH_UI_CROSS_GUIDANCE,
  statementNames,
  validateUiProgram,
} from "./openuiLibrary";
import { mergeStatements } from "@openuidev/react-lang";
import {
  buildImageToolDescription,
  buildMusicToolDescription,
  buildSpeechToolDescription,
  buildVideoToolDescription,
  defaultGenerationConfigPath,
  loadWhitelist,
  modelIds,
  preflightParamError,
  speechCloningPreflightError,
  videoPreflightError,
  type GenerationWhitelist,
  type ModelCatalogInfo,
  type WhitelistModelEntry,
} from "./whitelist";
import { OpenRouterClient } from "./openrouter";
import type { JobRegistry } from "./jobRegistry";
import { resolveReference, type ReferenceInput, type ReferenceModality } from "./referenceResolver";
import { sniffAudioMime } from "./audioMime";
import { sceneAssetsError, isSceneAssetType, SCENE_MAX_ASSETS } from "./sceneAssets";
import { checkScene, SCENE_SOURCE_CAP_BYTES, type SceneError } from "./sceneCheck";
import type { VideoJobService } from "./videoGeneration";
import { registerRenderSceneTool } from "./mcpRenderScene";
import type { SceneRenderer } from "./sceneRenderer";
import { SEARCH_TYPES, MAX_SEARCH_LIMIT, DEFAULT_SEARCH_LIMIT, type ArtifactSearch, type SearchResponse } from "./artifactSearch";

/**
 * Generation configuration injected through server options. The whitelist is
 * re-read per request (stateless handler) so config edits apply without a
 * restart; the catalog map is refreshed best-effort at startup.
 */
export interface GenerationOptions {
  apiKey: string;
  baseUrl: string;
  whitelistPath?: string;
  /** Shared, mutable: startup catalog enrichment writes price hints here */
  catalog?: Map<string, ModelCatalogInfo>;
  /** SQLite job registry location (default ~/.local/share/aurora/generations.db) */
  dbPath?: string;
  /** Poller cadence override (tests; default 30s per PRD #24) */
  pollIntervalMs?: number;
  /** Pending-job ceiling override (tests; default 15 minutes) */
  jobCeilingMs?: number;
  /** Constructed by the server at boot; create_video is registered only with one */
  videoService?: VideoJobService;
  /** Same SQLite registry the video service writes; image jobs are recorded here too */
  jobRegistry?: JobRegistry;
}

function resolveWhitelist(generation: GenerationOptions): GenerationWhitelist {
  return loadWhitelist(generation.whitelistPath ?? defaultGenerationConfigPath());
}

function registerCreateImageTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  mediaSizeCap: number,
  liveBus: LiveBus | undefined,
  generation: GenerationOptions
) {
  const whitelist = resolveWhitelist(generation);
  const client = new OpenRouterClient({ apiKey: generation.apiKey, baseUrl: generation.baseUrl });
  server.registerTool(
    "create_image",
    {
      title: "Generate image",
      description: buildImageToolDescription(whitelist, generation.catalog),
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        prompt: z.string().min(1).describe("Text prompt describing the image to generate"),
        model: z
          .enum(modelIds(whitelist.image) as [string, ...string[]])
          .describe("OpenRouter image model from the active whitelist"),
        resolution: z.string().optional().describe("Resolution hint, validated against the model's capabilities"),
        aspect_ratio: z.string().optional().describe("Aspect ratio hint, validated against the model's capabilities"),
        quality: z.string().optional().describe("Quality hint, validated against the model's capabilities"),
        references: z
          .array(REFERENCE_SCHEMA)
          .max(MAX_REFERENCES)
          .optional()
          .describe("Optional reference images for image-to-image generation; resolved to inline data URLs server-side"),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({ session_id, title, prompt, model, artifact_id, session_title, resolution, aspect_ratio, quality, references }) => {
      try {
        // Pre-flight: validate optional params for actionable errors instead of
        // upstream 400s (PRD #24 story 16). Caps come from the operator-curated
        // whitelist entry, not the OpenRouter catalog: the public catalog
        // exposes pricing only, so the whitelist is the only curated cap source
        // (amendment 2026-10-11 in issue #24).
        const entry: WhitelistModelEntry | undefined = resolveWhitelist(generation).image.find(
          (m) => m.id === model
        );
        if (!entry) return toolError(`model ${model} is not on the active whitelist`);
        for (const [param, value] of [
          ["resolution", resolution],
          ["aspect_ratio", aspect_ratio],
          ["quality", quality],
        ] as const) {
          if (value === undefined) continue;
          const key = param === "resolution" ? "resolutions" : param === "aspect_ratio" ? "aspect_ratios" : "qualities";
          const err = preflightParamError(entry, key, value);
          if (err) return toolError(err);
        }
        const generated = await client.generateImage({
          model,
          prompt,
          references: await resolveReferences(references as ReferenceInput[] | undefined, store, mediaSizeCap),
          resolution,
          aspect_ratio,
          quality,
        });
        const image = generated.images[0];
        const result = await store.pushMedia({
          session_id,
          title,
          type: "image",
          source: { base64: image.base64, mime: image.mime },
          artifact_id,
          session_title,
        });
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        // Image jobs complete inline but are recorded in the registry so
        // check_generation can look them up like any other generation job.
        let job_id: string | undefined;
        if (generation.jobRegistry) {
          job_id = `img-${crypto.randomUUID()}`;
          generation.jobRegistry.createJob({
            job_id,
            session_id,
            target_artifact_id: artifact_id,
            title,
            model,
            prompt,
          });
          generation.jobRegistry.updateJob(job_id, {
            status: "completed",
            usage_cost: generated.cost,
            artifact_id: artifact.artifact_id,
          });
        }
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const text = `${created ? "Generated" : "Replaced"} image artifact ${artifact.artifact_id} in session ${session_id} with ${model}. Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            artifact_id: artifact.artifact_id,
            created,
            deep_link,
            model,
            cost: generated.cost,
            job_id,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

function registerCreateSpeechTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  mediaSizeCap: number,
  liveBus: LiveBus | undefined,
  generation: GenerationOptions
) {
  const whitelist = resolveWhitelist(generation);
  const client = new OpenRouterClient({ apiKey: generation.apiKey, baseUrl: generation.baseUrl });
  server.registerTool(
    "create_speech",
    {
      title: "Generate speech",
      description: buildSpeechToolDescription(whitelist),
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        input: z.string().min(1).describe("Text to speak; priced per input character"),
        model: z
          .enum(modelIds(whitelist.speech) as [string, ...string[]])
          .describe("OpenRouter speech model from the active whitelist"),
        voice: z
          .string()
          .optional()
          .describe("Provider voice id; omitted voices fill from the model's whitelist default_voice"),
        instructions: z.string().optional().describe("Delivery style guidance, passed through to the provider"),
        speed: z.number().positive().optional().describe("Playback speed multiplier, passed through to the provider"),
        response_format: z
          .enum(["mp3", "wav"])
          .optional()
          .describe("Audio container for the generated speech (pcm excluded: unplayable in the browser)"),
        input_references: z
          .array(SPEECH_REFERENCE_SCHEMA)
          .max(3)
          .optional()
          .describe(
            "Optional voice-cloning clips (1-3; audio artifacts, files, base64, or urls, each with an optional transcript); requires a cloning-capable model"
          ),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({
      session_id,
      title,
      input,
      model,
      voice,
      instructions,
      speed,
      response_format,
      input_references,
      artifact_id,
      session_title,
    }) => {
      try {
        const entry: WhitelistModelEntry | undefined = resolveWhitelist(generation).speech.find(
          (m) => m.id === model
        );
        if (!entry) return toolError(`model ${model} is not on the active whitelist`);
        // Voice-cloning preflight (spec #55 story 17): fail fast and legibly
        // before any provider spend.
        const refs = (input_references ?? []) as ReferenceInput[];
        const cloningError = speechCloningPreflightError(entry, refs.length > 0);
        if (cloningError) return toolError(cloningError);
        // Omitted voice fills from the whitelist entry; without it the
        // provider 400s (verified live during the design session).
        const resolvedVoice = voice ?? entry.default_voice;
        const resolved = [];
        // Positional transcripts: undefined stays in place so referenceTranscripts[i]
        // aligns with references[i] even when earlier clips omit their transcript.
        const transcripts: (string | undefined)[] = [];
        for (const ref of refs) {
          // Speech references are modality-aware: audio artifacts/clips are
          // accepted (images stay on the image path).
          resolved.push((await resolveReference(ref, store, mediaSizeCap, "speech")).dataUrl);
          transcripts.push(ref.transcript);
        }
        const generated = await client.generateSpeech({
          model,
          input,
          voice: resolvedVoice,
          instructions,
          speed,
          response_format: response_format ?? "mp3",
          references: resolved.length > 0 ? resolved : undefined,
          referenceTranscripts: transcripts.some((t) => t !== undefined) ? transcripts : undefined,
        });
        const result = await store.pushMedia({
          session_id,
          title,
          type: "audio",
          source: {
            base64: Buffer.from(generated.bytes).toString("base64"),
            // Sniffed from bytes at push; content-type header is the fallback.
            mime: generated.mime,
          },
          artifact_id,
          session_title,
        });
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        // Speech jobs complete inline but are recorded in the registry so
        // check_generation can look them up like any other generation job.
        let job_id: string | undefined;
        if (generation.jobRegistry) {
          job_id = `speech-${crypto.randomUUID()}`;
          generation.jobRegistry.createJob({
            job_id,
            session_id,
            target_artifact_id: artifact_id,
            title,
            model,
            prompt: input,
          });
          generation.jobRegistry.updateJob(job_id, {
            status: "completed",
            artifact_id: artifact.artifact_id,
          });
        }
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const text = `${created ? "Generated" : "Replaced"} speech artifact ${artifact.artifact_id} in session ${session_id} with ${model}${resolvedVoice ? ` (voice ${resolvedVoice})` : ""}. Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            artifact_id: artifact.artifact_id,
            created,
            deep_link,
            model,
            ...(resolvedVoice !== undefined ? { voice: resolvedVoice } : {}),
            job_id,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

function registerCreateMusicTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  mediaSizeCap: number,
  liveBus: LiveBus | undefined,
  generation: GenerationOptions
) {
  const whitelist = resolveWhitelist(generation);
  const client = new OpenRouterClient({ apiKey: generation.apiKey, baseUrl: generation.baseUrl });
  server.registerTool(
    "create_music",
    {
      title: "Generate music",
      description: buildMusicToolDescription(whitelist),
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        prompt: z.string().min(1).describe("Text prompt describing the song to generate"),
        model: z
          .enum(modelIds(whitelist.music) as [string, ...string[]])
          .describe("OpenRouter music model from the active whitelist"),
        references: z
          .array(REFERENCE_SCHEMA)
          .max(MAX_REFERENCES)
          .optional()
          .describe(
            "Optional reference images for conditioning — the model themes the song on the supplied picture; resolved to inline data URLs server-side"
          ),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({ session_id, title, prompt, model, references, artifact_id, session_title }) => {
      try {
        // Pre-flight: the whitelist is the curated cap source; a non-
        // whitelisted model fails fast and legibly (spec #55 story 17).
        const entry: WhitelistModelEntry | undefined = resolveWhitelist(generation).music.find(
          (m) => m.id === model
        );
        if (!entry) return toolError(`model ${model} is not on the active whitelist`);
        const generated = await client.generateMusic({
          model,
          prompt,
          references: await resolveReferences(references as ReferenceInput[] | undefined, store, mediaSizeCap),
        });
        const result = await store.pushMedia({
          session_id,
          title,
          type: "audio",
          // The provider ignores requested formats; the store sniffs the
          // mime from the decoded bytes (spec #55 decision 7).
          source: { base64: generated.base64, mime: "audio/mpeg" },
          artifact_id,
          session_title,
          transcript: generated.transcript,
        });
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        // Music jobs complete inline but are recorded in the registry so
        // check_generation can look them up like any other generation job.
        let job_id: string | undefined;
        if (generation.jobRegistry) {
          job_id = `music-${crypto.randomUUID()}`;
          generation.jobRegistry.createJob({
            job_id,
            session_id,
            target_artifact_id: artifact_id,
            title,
            model,
            prompt,
          });
          generation.jobRegistry.updateJob(job_id, {
            status: "completed",
            usage_cost: generated.cost,
            artifact_id: artifact.artifact_id,
          });
        }
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const text = `${created ? "Generated" : "Replaced"} audio artifact ${artifact.artifact_id} in session ${session_id} with ${model}. Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            artifact_id: artifact.artifact_id,
            created,
            deep_link,
            model,
            cost: generated.cost,
            transcript: generated.transcript,
            job_id,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

function registerCreateVideoTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  mediaSizeCap: number,
  liveBus: LiveBus | undefined,
  generation: GenerationOptions
) {
  const whitelist = resolveWhitelist(generation);
  const service = generation.videoService!;
  server.registerTool(
    "create_video",
    {
      title: "Generate video",
      description: buildVideoToolDescription(whitelist, generation.catalog),
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        prompt: z.string().min(1).describe("Text prompt describing the video to generate"),
        model: z
          .enum(modelIds(whitelist.video) as [string, ...string[]])
          .describe("OpenRouter video model from the active whitelist"),
        duration: z.number().int().positive().optional().describe("Video duration in seconds, validated against the model's capabilities"),
        resolution: z.string().optional().describe("Resolution hint, validated against the model's capabilities"),
        aspect_ratio: z.string().optional().describe("Aspect ratio hint, validated against the model's capabilities"),
        generate_audio: z.boolean().optional().describe("Generate audio alongside the video"),
        references: z
          .array(REFERENCE_SCHEMA.extend({ role: REFERENCE_ROLES.optional() }))
          .max(MAX_REFERENCES)
          .optional()
          .describe(
            "Optional image references; role `style` (default) guides style, `first_frame`/`last_frame` set image-to-video frames"
          ),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({ session_id, title, prompt, model, duration, resolution, aspect_ratio, generate_audio, references, artifact_id, session_title }) => {
      try {
        // Pre-flight validation against the model's whitelist entry caps for
        // actionable errors instead of upstream 400s (PRD #24 story 16).
        const entry: WhitelistModelEntry | undefined = resolveWhitelist(generation).video.find(
          (m) => m.id === model
        );
        if (!entry) return toolError(`model ${model} is not on the active whitelist`);
        const preflightError = videoPreflightError(entry, { duration, resolution, aspect_ratio, generate_audio });
        if (preflightError) return toolError(preflightError);
        // Role routing (PRD #24 References): `style` (default) feeds the
        // provider's reference list (reference-to-video); first/last frame
        // roles feed the frame-image list (image-to-video).
        const inputReferences: string[] = [];
        const frameImages: { url: string; frame_type: "first_frame" | "last_frame" }[] = [];
        for (const ref of (references ?? []) as (ReferenceInput & { role?: string })[]) {
          const { dataUrl } = await resolveReference(ref, store, mediaSizeCap);
          if (ref.role === "first_frame" || ref.role === "last_frame") {
            frameImages.push({ url: dataUrl, frame_type: ref.role });
          } else {
            inputReferences.push(dataUrl);
          }
        }
        // Immediate response: registry row is pending before we return; the
        // background poller owns everything after this point.
        const job = await service.submit({
          session_id,
          target_artifact_id: artifact_id,
          title,
          model,
          prompt,
          duration,
          resolution,
          aspect_ratio,
          generate_audio,
          inputReferences: inputReferences.length > 0 ? inputReferences : undefined,
          frameImages: frameImages.length > 0 ? frameImages : undefined,
        });
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const priceHint = generation.catalog?.get(model)?.priceHint ?? entry.note;
        const text =
          `Submitted video generation job ${job.job_id} with ${model}` +
          (priceHint ? ` (~${priceHint})` : "") +
          `. It will appear in session ${session_id} when complete. Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            job_id: job.job_id,
            deep_link,
            model,
            price_hint: priceHint,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

function registerCheckGenerationTool(
  server: McpServer,
  baseUrl: string,
  generation: GenerationOptions
) {
  const registry = generation.jobRegistry!;
  const service = generation.videoService;
  server.registerTool(
    "check_generation",
    {
      title: "Check generation job",
      description:
        "Check the status of a generation job (create_video / create_image). " +
        "Returns {status, artifact_id?, deep_link?, cost?}. If the job completed but the " +
        "background poller has not processed it yet, this check drives the completion " +
        "(artifact push, live update, registry update) so the artifact lands immediately.",
      inputSchema: {
        job_id: ID_SCHEMA.describe(
          "Job id as returned by create_video (or create_image's job_id)"
        ),
      },
    },
    async ({ job_id }) => {
      try {
        const job = registry.getJob(job_id);
        if (!job) {
          return toolError(
            `Unknown job id ${job_id}: no generation job with that id exists in the registry. ` +
              "Use the job_id returned by create_video."
          );
        }
        // Pending job: a single live status GET; if the provider already
        // reached a terminal state the shared completion path runs here, so
        // an eager agent gets its artifact without waiting for the poller.
        let providerError: string | undefined;
        if (job.status === "pending" && service) {
          const poll = await service.pollOnce(job_id);
          providerError = poll.error;
        }
        const current = registry.getJob(job_id)!;
        const deep_link = `${baseUrl}${sessionPath(current.session_id)}`;
        const text =
          `Generation job ${job_id} is ${current.status}` +
          (current.artifact_id ? `; artifact ${current.artifact_id} in session ${current.session_id}. Deep link: ${deep_link}` : `.`) +
          (providerError ? ` Provider error: ${providerError}` : "");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            status: current.status,
            artifact_id: current.artifact_id ?? undefined,
            deep_link: current.artifact_id ? deep_link : undefined,
            cost: current.usage_cost ?? undefined,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

/** Default page size for list_sessions (spec #67 D6). */
const DEFAULT_SESSION_PAGE = 50;

/** Hard ceiling on one list_sessions page, so no call can flood a context. */
const MAX_SESSION_PAGE = 200;

/**
 * Read surface (spec #67 D3/D4, ADR-0008): discover sessions, decide what is
 * readable from artifact metadata, then read content mapped by type. Every
 * read response is produced by artifactReads.mapArtifactToContent.
 */
function registerReadTools(server: McpServer, store: ArtifactStore, baseUrl: string) {
  server.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description:
        "List aurora sessions, most recent activity first, paginated. Returns {sessions, total, offset, limit}; " +
        "each session carries session_id, title, created_at, last_activity, plus kind and retention_days for channel sessions. " +
        "Page with offset until offset + sessions.length reaches total. " +
        "Use list_artifacts(session_id) to see what a session produced.",
      inputSchema: {
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Zero-based index of the first session to return (default 0)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_SESSION_PAGE)
          .optional()
          .describe(`Page size (default ${DEFAULT_SESSION_PAGE}, max ${MAX_SESSION_PAGE})`),
      },
    },
    async ({ offset, limit }) => {
      try {
        const pageOffset = offset ?? 0;
        const pageLimit = limit ?? DEFAULT_SESSION_PAGE;
        const page = await store.listSessions(pageOffset, pageLimit);
        const text =
          page.sessions.length === 0
            ? `No sessions at offset ${pageOffset} (${page.total} total).`
            : `${page.sessions.length} of ${page.total} sessions (offset ${pageOffset}, limit ${pageLimit}), most recent activity first:\n` +
              page.sessions
                .map(
                  (s) =>
                    `${s.session_id} | ${s.title} | last_activity ${s.last_activity} | created ${s.created_at}` +
                    (s.kind === "channel" ? ` | channel retention ${s.retention_days}d` : "")
                )
                .join("\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            sessions: page.sessions,
            total: page.total,
            offset: pageOffset,
            limit: pageLimit,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    "list_artifacts",
    {
      title: "List session artifacts",
      description:
        "List a session's artifacts in push order with type, mime, and size — decide here which ones you can read, " +
        "then call read_artifact for the content.\n" +
        READ_ARTIFACT_TYPE_TABLE,
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id from list_sessions, or one you minted yourself"),
      },
    },
    async ({ session_id }) => {
      try {
        const session = await store.getSession(session_id);
        if (!session) {
          return toolError(
            `Unknown session ${session_id}. Use list_sessions to see existing sessions, or push an artifact to create one.`
          );
        }
        const artifacts = await store.listArtifacts(session_id);
        const text =
          artifacts.length === 0
            ? `Session ${session_id} (${session.title}) has no artifacts yet.`
            : `${artifacts.length} artifacts in session ${session_id} (${session.title}):\n` +
              artifacts
                .map(
                  (a) =>
                    `${a.artifact_id} | ${a.type} | ${a.title} | mime ${a.mime ?? "-"} | ` +
                    `${a.size === undefined ? "-" : `${a.size} bytes`} | seq ${a.seq} | updated ${a.updated_at}`
                )
                .join("\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            session_title: session.title,
            artifacts,
            total: artifacts.length,
            deep_link: `${baseUrl}${sessionPath(session_id)}`,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    "read_artifact",
    {
      title: "Read artifact",
      description:
        "Read one artifact's content, mapped by artifact type so you only ever receive content you can consume.\n" +
        READ_ARTIFACT_TYPE_TABLE +
        "\nWhen a mermaid/chart/ui/scene read is truncated, call again with the offset stated in the marker.",
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id that owns the artifact"),
        artifact_id: ID_SCHEMA.describe("Artifact id from list_artifacts"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Byte offset to continue a truncated mermaid/chart/ui/scene read from; use the offset stated in the truncation marker"
          ),
      },
    },
    async ({ session_id, artifact_id, offset }) => {
      try {
        const meta = await store.getArtifactMeta(session_id, artifact_id);
        if (!meta) {
          return toolError(
            `Unknown artifact ${artifact_id} in session ${session_id}. ` +
              "Use list_sessions then list_artifacts to find a valid artifact_id."
          );
        }
        const payload = await readPayload(store, session_id, meta);
        const deep_link = `${baseUrl}${artifactPath(session_id, artifact_id)}`;
        const usedBy = isSceneAssetType(meta.type) ? await store.scenesUsing(session_id, artifact_id) : undefined;
        const content = mapArtifactToContent(meta, payload, {
          offset,
          deepLink: deep_link,
          usedBy,
          blobUrl: `${baseUrl}/api/preview/sessions/${encodeURIComponent(session_id)}/artifacts/${encodeURIComponent(artifact_id)}/blob`,
        });
        // Some MCP clients surface only structuredContent and drop content[], so
        // mirror the text there; image bytes are never copied (no text block).
        const texts = content.flatMap((block) => (block.type === "text" ? [block.text] : []));
        // A scene's mirrored text stays its code alone; its assets are a field of their own.
        const assets = meta.type === "scene" ? meta.assets : undefined;
        // A Sculta model's likewise stays its source, so it can be copied back into Sculta.
        const sculta = meta.sculta_version && {
          version: meta.sculta_version,
          rebuild_command: SCULTA_REBUILD_COMMAND,
          ...(usedBy?.length ? { used_by: usedBy.map(({ artifact_id, title }) => ({ artifact_id, title })) } : {}),
        };
        const text = assets || sculta ? texts.slice(0, 1) : texts;
        return {
          content,
          structuredContent: {
            session_id,
            artifact_id,
            type: meta.type,
            title: meta.title,
            mime: meta.mime,
            size: meta.size,
            deep_link,
            ...(text.length > 0 ? { text: text.join("\n") } : {}),
            ...(assets ? { assets } : {}),
            ...(sculta ? { sculta } : {}),
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

/**
 * Search tool (spec #118, D10, ADR-0013): a fourth read tool, additive beside
 * the three above. The search service is a process-level singleton injected
 * per request, because this surface builds a fresh MCP server every time.
 */
function registerSearchTool(server: McpServer, store: ArtifactStore, baseUrl: string, search: ArtifactSearch) {
  server.registerTool(
    "search_artifacts",
    {
      title: "Search artifacts",
      description:
        "Find artifacts by wording across every session, or within one session. Returns one hit per artifact " +
        "(best first) with a short snippet and a deep link; call read_artifact(session_id, artifact_id) to read one. " +
        "The response states its mode: \"keyword\" matches the words of the query literally (with the reason when " +
        "semantic matching is unavailable, so rephrase with literal terms), \"hybrid\" also matches by meaning. " +
        "Audio and video artifacts are not searchable.",
      inputSchema: {
        query: z.string().min(1).describe("What to look for, in your own words or with exact strings such as ids and tool names"),
        session_id: ID_SCHEMA.optional().describe("Restrict the search to this session (from list_sessions); omit to search every session"),
        type: z.enum(SEARCH_TYPES).optional().describe("Restrict the search to one artifact type"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_SEARCH_LIMIT)
          .optional()
          .describe(`Maximum hits (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT})`),
      },
    },
    async ({ query, session_id, type, limit }) => {
      try {
        if (query.trim().length === 0) return toolError("query must not be blank");
        if (session_id !== undefined && !(await store.getSession(session_id))) {
          return toolError(`Unknown session ${session_id}. Use list_sessions to see existing sessions.`);
        }
        const response = await search.search({ query, session_id, type, limit });
        const hits = response.hits.map((hit) => ({
          ...hit,
          deep_link: `${baseUrl}${artifactPath(hit.session_id, hit.artifact_id)}`,
        }));
        return {
          content: [{ type: "text" as const, text: searchText(response, hits.length) }],
          structuredContent: { ...response, hits },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

function searchText(response: SearchResponse, shown: number): string {
  const mode = response.mode === "keyword" && response.reason ? `keyword (${response.reason})` : response.mode;
  const head = `${shown} of ${response.total} matching artifacts, mode ${mode}`;
  if (shown === 0) return head;
  const lines = response.hits.map(
    (h) => `${h.session_id} | ${h.artifact_id} | ${h.type} | ${h.title} | updated ${h.updated_at} | ${h.snippet}`
  );
  return [head, ...lines, "Use read_artifact(session_id, artifact_id) to read a hit."].join("\n");
}

/**
 * Load the payload a read needs: audio, video and asset files resolve to null so
 * their bytes never enter the process (a Sculta model reads as its source) (spec #67 D4). Images are loaded whole because the
 * decoded cap is enforced by the mapper, which names the blob URL instead of
 * shipping over-cap bytes.
 */
async function readPayload(
  store: ArtifactStore,
  sessionId: string,
  meta: ArtifactMeta
): Promise<ArtifactReadPayload> {
  if (meta.type === "asset") {
    const source = await store.scultaSource(sessionId, meta.artifact_id);
    return source === null ? null : { text: source };
  }
  if (meta.type === "audio" || meta.type === "video") return null;
  if (meta.type === "image") {
    const blob = await store.blobPath(sessionId, meta.artifact_id);
    if (!blob) throw new Error(`Image artifact ${meta.artifact_id} has no snapshot blob on disk`);
    return { bytes: new Uint8Array(await Bun.file(blob).arrayBuffer()) };
  }
  const artifact = await store.getArtifact(sessionId, meta.artifact_id);
  return { text: artifact?.content ?? "" };
}

export const MCP_PATH = "/mcp";

/**
 * Tool-level error: returned as an isError result with an actionable message
 * so the agent can fall back (e.g. write to disk and push by path) instead of
 * the transport failing.
 */
function toolError(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

/**
 * Channel params (spec #86, ADR-0009): accepted by push_ui and push_markdown
 * only. A channel is a sticky session whose artifacts are pruned by
 * retention on every later push.
 */
const CHANNEL_INPUT_SCHEMA = {
  session_kind: z
    .enum(["channel"])
    .optional()
    .describe(
      'Set "channel" to make this session a durable channel (sticky; pushes into it prune artifacts older than retention_days). Omit for an ordinary session.'
    ),
  retention_days: z
    .number()
    .int()
    .min(1)
    .max(365)
    .optional()
    .describe("Channel retention in days (default 30 on first upgrade). Requires session_kind: channel unless the session is already a channel."),
};

/**
 * Validate channel params against the session's current kind before anything
 * is written. retention_days on a session that is not (and is not being made)
 * a channel would let an agent believe a session is retained when it is not.
 */
async function resolveChannel(
  store: ArtifactStore,
  sessionId: string,
  sessionKind: "channel" | undefined,
  retentionDays: number | undefined
): Promise<{ channel?: ChannelOptions; error?: string }> {
  if (sessionKind === "channel") return { channel: { retention_days: retentionDays } };
  if (retentionDays === undefined) return {};
  const existing = await store.getSession(sessionId);
  if (existing?.kind === "channel") return { channel: { retention_days: retentionDays } };
  return {
    error:
      `retention_days requires session_kind: "channel" — session ${sessionId} is not a channel. ` +
      'Pass session_kind: "channel" together with retention_days to make it one, or drop retention_days.',
  };
}

/** Channel suffix for push responses: empty for ordinary sessions. */
function channelSummary(result: PushResult) {
  const { session, pruned } = result;
  if (session.kind !== "channel") return { text: "", structured: {} };
  const detail = `retention ${session.retention_days}d${pruned.length > 0 ? `, pruned ${pruned.length}` : ""}`;
  return {
    text: ` Session is a channel (${detail}).`,
    structured: { session_kind: "channel" as const, retention_days: session.retention_days, pruned: pruned.length },
  };
}

const ID_SCHEMA = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "alphanumerics, dot, underscore, hyphen; max 128 chars");

const OPTIONAL_ID_SCHEMA = ID_SCHEMA.optional().describe(
  "Replace an existing artifact in place when provided"
);

const SESSION_TITLE_SCHEMA = z
  .string()
  .optional()
  .describe("Session title, honored only when the session is created by this push");

/** Media source: exactly one variant. Validated by the store on push. */
const MEDIA_SOURCE_SCHEMA = z
  .object({
    path: z.string().optional().describe("Absolute local file path to snapshot"),
    base64: z.string().optional().describe("Inline base64-encoded media bytes (size-capped)"),
    mime: z.string().optional().describe("Mime type, required with base64"),
    url: z.string().optional().describe("Remote URL, fetched server-side (size-capped)"),
  })
  .describe("Media source: provide exactly one of path, base64+mime, or url");

const MAX_REFERENCES = 8;

/**
 * Generation reference-image entry: exactly one variant is present per
 * entry (validated by the resolver at call time). Artifact references must
 * be image artifacts; all variants resolve to inline data URLs server-side.
 */
const REFERENCE_SCHEMA = z
  .object({
    artifact: z
      .object({ session_id: ID_SCHEMA, artifact_id: ID_SCHEMA })
      .optional()
      .describe("Prior aurora image artifact to reference by id"),
    path: z.string().optional().describe("Absolute local image file path"),
    base64: z.string().optional().describe("Inline base64-encoded image bytes"),
    mime: z.string().optional().describe("Mime type, required with base64"),
    url: z.string().optional().describe("Remote image URL"),
  })
  .describe("Reference image: provide exactly one of artifact, path, base64+mime, or url");

const REFERENCE_ROLES = z
  .enum(["style", "first_frame", "last_frame"])
  .describe("Reference role; defaults to style");

/**
 * Speech voice-cloning reference entry (spec #57): the shared reference
 * schema plus an optional per-clip transcript forwarded as a paired text
 * part; resolver accepts audio clips on the speech modality.
 */
const SPEECH_REFERENCE_SCHEMA = REFERENCE_SCHEMA.extend({
  transcript: z.string().optional().describe("Optional clip transcript forwarded to the model alongside the audio"),
});

/** Resolve every reference entry to an inline data URL for the provider. */
async function resolveReferences(
  refs: ReferenceInput[] | undefined,
  store: ArtifactStore,
  mediaSizeCap: number
): Promise<string[] | undefined> {
  if (!refs || refs.length === 0) return undefined;
  const resolved: string[] = [];
  for (const ref of refs) {
    resolved.push((await resolveReference(ref, store, mediaSizeCap)).dataUrl);
  }
  return resolved;
}

/**
 * push_ui (issue #39, spec #37): the agent composes a complete openui-lang
 * program against the aurora component library (lib/openuiLibrary.ts). The
 * description is generated from that library definition — never hand-written.
 * Validation runs at push time before snapshot; invalid or dropped statements
 * are returned as structured, self-correcting errors.
 */
function registerPushUiTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  liveBus?: LiveBus
) {
  server.registerTool(
    "push_ui",
    {
      title: "Push UI dashboard artifact",
      description: generateUiToolDescription(),
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        program: z
          .string()
          .min(1)
          .describe("Complete openui-lang program (one statement per line) against the aurora component library"),
        mode: z
          .enum(["replace", "patch"])
          .optional()
          .describe(
            '"replace" (default): program is the complete replacement. "patch": program holds only changed/new statements; they are merged server-side into the artifact_id snapshot by statement name (same name replaces, new name adds, missing kept) and the MERGED full program is stored as the new snapshot. Requires artifact_id.'
          ),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
        ...CHANNEL_INPUT_SCHEMA,
      },
    },
    async ({ session_id, title, program, mode, artifact_id, session_title, session_kind, retention_days }) => {
      try {
        const { channel, error: channelError } = await resolveChannel(
          store,
          session_id,
          session_kind,
          retention_days
        );
        if (channelError) return toolError(channelError);
        // Patch mode (issue #41): merge server-side against the previous
        // snapshot's source; the merged full program becomes the new immutable
        // snapshot (ADR 0002 — deltas are never stored).
        let merged = false;
        if (mode === "patch") {
          if (!artifact_id) {
            return toolError(
              'mode "patch" requires artifact_id — the snapshot to merge into. ' +
                "Push a full program (no mode) first, or omit mode to replace."
            );
          }
          const existing = await store.getArtifact(session_id, artifact_id);
          if (!existing) {
            return toolError(
              `Artifact ${artifact_id} not found in session ${session_id} — nothing to patch. ` +
                "Push a full program instead, or check the artifact_id."
            );
          }
          if (existing.meta.type !== "ui") {
            return toolError(
              `Artifact ${artifact_id} is a ${existing.meta.type} artifact — patch mode applies only to ui artifacts. ` +
                "Use a full push (no mode) to replace it with a UI artifact."
            );
          }
          program = mergeStatements(existing.content, program);
          merged = true;
        }
        // Push-time validation before snapshot (spec #37). Every invalid or
        // dropped statement is surfaced — never silently hidden. In patch mode
        // this validates the merged result, so caps apply to the merge too.
        const errors = validateUiProgram(program);
        if (errors.length > 0) return toolError(formatUiProgramErrors(errors));
        const result = await store.pushUi({ session_id, title, program, artifact_id, session_title, channel });
        // Thin live-update event: clients refetch content over HTTP.
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const ch = channelSummary(result);
        const text = `${merged ? "Patched" : created ? "Pushed" : "Replaced"} UI artifact ${artifact.artifact_id} in session ${session_id}.${ch.text} Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            artifact_id: artifact.artifact_id,
            created,
            merged,
            ...ch.structured,
            // Patch merge is by name; echoing the final statement-name list
            // lets the agent chain patches without holding the old program.
            ...(merged ? { statement_names: statementNames(program) } : {}),
            deep_link,
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

function registerMediaTool(
  server: McpServer,
  name: "push_image" | "push_video" | "push_audio",
  artifactType: "image" | "video" | "audio",
  store: ArtifactStore,
  baseUrl: string,
  mediaSizeCap: number,
  liveBus?: LiveBus
) {
  server.registerTool(
    name,
    {
      title: `Push ${artifactType} artifact`,
      description:
        `Push an ${artifactType} artifact to an aurora preview session. ` +
        "Source is an absolute local path, inline base64+mime, or a remote url; " +
        "bytes are snapshotted into the store on receipt. " +
        "Creates the session implicitly on first push. Returns a deep link.",
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        source: MEDIA_SOURCE_SCHEMA,
        // Audio carries an optional transcript (lyrics, narration text)
        // persisted with the artifact metadata (spec #55 decision 10).
        ...(artifactType === "audio"
          ? { transcript: z.string().optional().describe("Optional transcript (lyrics, narration text) shown with the audio player") }
          : {}),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({ session_id, title, source, artifact_id, session_title, transcript }) => {
      try {
        const result = await store.pushMedia({
          session_id,
          title,
          type: artifactType,
          source: source as MediaSource,
          artifact_id,
          session_title,
          size_cap: mediaSizeCap,
          transcript,
        });
        // Thin live-update event: clients refetch content over HTTP.
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const text = `${created ? "Pushed" : "Replaced"} artifact ${artifact.artifact_id} in session ${session_id}. Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            artifact_id: artifact.artifact_id,
            created,
            deep_link,
            // Audio push results echo the transcript (spec #55 decision 10).
            ...(artifact.transcript !== undefined ? { transcript: artifact.transcript } : {}),
          },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

const PUSH_ASSET_DESCRIPTION = (capMib: number) =>
  `Push a 3D model or lighting file to an aurora preview session as an asset. A person who opens a model (glb, stl, obj, ply) sees it in 3D and can orbit it, in Chrome or Edge 152+; an hdr shows as a file. ` +
  `The file is checked, then stored byte for byte: at most ${capMib} MiB, self-contained (no multi-file .gltf or .mtl, no Draco, Meshopt or KTX2 compression; a .glb keeps every buffer and image inside). ` +
  "If aurora can read the file, pass source: { path } (absolute, on aurora's machine) or { url } (fetched by aurora): returns a deep link and the artifact_id. " +
  "Otherwise (aurora in a container cannot see your files) leave source out: returns a one-time upload link, its expiry and a curl command. Run the command with your file's path; it prints the artifact_id and deep link, or why it failed. " +
  "Push the same artifact_id to replace a model. " +
  `format "sculta" takes Sculta source (UTF-8, at most ${SCULTA_SOURCE_CAP / 1024} KiB): aurora builds it once, in strict mode with every named part, within ${SCULTA_BUILD_LIMIT_MS / 1000} s, and shows the .glb. ` +
  "load() and other file imports are not supported, and up is not accepted. A failed build returns Sculta's error and stores nothing: fix the source and send it again, to the same upload link if you used one. read_artifact returns the source.";

function registerPushAssetTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  sizeCap: number,
  liveBus: LiveBus | undefined,
  uploads: UploadLinks,
  buildLimitMs?: number
) {
  server.registerTool(
    "push_asset",
    {
      title: "Push 3D model, Sculta source or lighting file",
      description: PUSH_ASSET_DESCRIPTION(sizeCap / 1048576),
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        format: z.enum(PUSH_FORMATS).describe("The file's format; sculta is source that aurora builds into a model"),
        source: z
          .object({
            path: z.string().optional().describe("Absolute file path on aurora's machine"),
            url: z.string().optional().describe("URL, fetched server-side"),
          })
          .optional()
          .describe("Exactly one of path or url. Leave out to get an upload link"),
        up: z
          .enum(["y", "z"])
          .optional()
          .describe('Which axis of the model points up in the viewer (default "y"; CAD exports are often "z"). Models only, not sculta'),
        description: z.string().optional().describe("What the file holds; search finds an asset by its title and this"),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({ session_id, title, format, source, up, description, artifact_id, session_title }) => {
      try {
        if (source && (source.path === undefined) === (source.url === undefined)) {
          return toolError("source needs exactly one of path or url.");
        }
        if ((format === "hdr" || format === "sculta") && up !== undefined) {
          return toolError(`up applies to pushed model files only; leave it out for ${format}.`);
        }
        const push = { session_id, title, format, up, description, artifact_id, session_title };
        if (!source) {
          const { token, expiresAt } = uploads.create(push);
          const upload_url = `${baseUrl}${UPLOAD_PREFIX}/${token}`;
          const expires_at = new Date(expiresAt).toISOString();
          const command = `curl --fail-with-body -sS -T 'asset.${format}' '${upload_url}'`;
          const text =
            `Nothing is stored yet. Send the file to ${upload_url} before ${expires_at}:\n\n${command}\n\n` +
            `Replace asset.${format} with your file's path. The link works once; if the upload is refused, fix the file and run it again.`;
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { upload_url, expires_at, command },
          };
        }
        const bytes = await readAssetSource(
          source.path !== undefined ? { path: source.path } : { url: source.url! },
          sizeCap
        );
        const stored = await storeAsset({ store, liveBus, baseUrl, sizeCap, buildLimitMs, readByAurora: true }, push, bytes);
        if (!stored.ok) return toolError(stored.message);
        const { result: { artifact, created }, result, deep_link } = stored;
        const ch = channelSummary(result);
        const text = `${created ? "Pushed" : "Replaced"} asset artifact ${artifact.artifact_id} in session ${session_id}.${ch.text} Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { session_id, artifact_id: artifact.artifact_id, created, ...ch.structured, deep_link },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

const PUSH_SCENE_DESCRIPTION = `Push a Three.js scene to an aurora preview session, shown live to the human in Chrome or Edge 152+ (other browsers show why they cannot run it, instead of the scene). Returns a deep link and the artifact_id. Only syntax, the default export and imports are checked: the scene is NOT run or rendered by this call.

The code is a JavaScript module (no TypeScript, no JSX), at most ${SCENE_SOURCE_CAP_BYTES / 1024} KiB:

import * as THREE from 'three';
export const duration = 10; // seconds, loops; omit for a static scene
export default function ({ renderer, width, height, assets }) { // may be async
  // build with ordinary Three.js
  return {
    scene, // THREE.Scene
    camera, // THREE.Camera
    update(t) {}, // optional: pose everything from t alone
    render() {}, // optional: replaces renderer.render(scene, camera), e.g. for bloom
  };
}

Rules:
- aurora owns the renderer, canvas, clock and resizing: do not create a renderer, add elements or start an animation loop.
- Every loop must end: an endless loop freezes the human's whole aurora tab.
- update(t) must compute the whole scene from t alone; never accumulate state between frames, or moments cannot be shown out of order.
- Import only 'three' and 'three/addons/*'. The scene has no network: no remote textures, fonts or models, only the assets you pass (data: and blob: images work; await them in the default export). Large data: URLs can fail a headless render, so for images over a few MB use THREE.CanvasTexture or a blob: URL.
- Push the same artifact_id to fix or update a scene. It replaces title, description, code and assets (left out means none).

assets lets the code load files already in this session: push_asset models and lighting, and push_image pictures as textures. Pass assets: { ship: "<artifact_id>" } and load each name from its URL with an ordinary Three.js loader:

import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
export default async function ({ assets }) {
  const { scene: ship } = await new GLTFLoader().loadAsync(assets.ship);
  // ...
}

At most ${SCENE_MAX_ASSETS} assets and ${DEFAULT_MEDIA_SIZE_CAP / 1048576} MiB in total; names are JavaScript identifiers. A scene can load only what it declares. Replacing an asset (same artifact_id) changes every scene using it; a deleted one makes the scene show an error.`;

const RENDER_NEXT_STEP =
  "Call render_scene with this session_id and artifact_id to see stills and runtime errors before saying it works.";

function sceneErrorText(errors: SceneError[]): string {
  const lines = errors.map((e) => `- ${e.line === undefined ? "" : `line ${e.line}, column ${e.column}: `}${e.message}`);
  return `Scene rejected, nothing was stored:\n${lines.join("\n")}`;
}

function registerPushSceneTool(
  server: McpServer,
  store: ArtifactStore,
  baseUrl: string,
  liveBus: LiveBus | undefined,
  canRender: boolean,
  assetCap: number
) {
  server.registerTool(
    "push_scene",
    {
      title: "Push Three.js scene",
      description: canRender ? `${PUSH_SCENE_DESCRIPTION}\n\nNext step: ${RENDER_NEXT_STEP}` : PUSH_SCENE_DESCRIPTION,
      inputSchema: {
        session_id: ID_SCHEMA.describe("Session id; agent-minted, unique per agent run"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        code: z.string().min(1).describe("The scene's JavaScript module source"),
        description: z
          .string()
          .optional()
          .describe("What the scene shows; search finds a scene by its title and this, never by its code"),
        assets: z
          .record(z.string(), ID_SCHEMA)
          .optional()
          .describe("Files the code loads: name to artifact_id of an asset or image in this session"),
        artifact_id: OPTIONAL_ID_SCHEMA,
        session_title: SESSION_TITLE_SCHEMA,
      },
    },
    async ({ session_id, title, code, description, assets, artifact_id, session_title }) => {
      try {
        const check = checkScene(code);
        if (!check.ok) return toolError(sceneErrorText(check.errors));
        const refusal = assets && (await sceneAssetsError(store, session_id, assets, assetCap));
        if (refusal) return toolError(`${refusal} Nothing was stored.`);
        const result = await store.pushScene({ session_id, title, code, description, assets, artifact_id, session_title });
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const text =
          `${created ? "Pushed" : "Replaced"} scene artifact ${artifact.artifact_id} in session ${session_id}. ` +
          "It has not been rendered: only syntax and imports were checked" +
          (canRender ? `. ${RENDER_NEXT_STEP}` : ", and no visual check is available, so ask the human to look.") +
          ` Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { session_id, artifact_id: artifact.artifact_id, created, rendered: false, deep_link },
        };
      } catch (err) {
        return toolError(err instanceof Error ? err.message : String(err));
      }
    }
  );
}

/**
 * Handle one request to the MCP endpoint. Stateless mode: a fresh transport
 * (and server instance) per request, no session id issued, per the official
 * SDK guidance for serverless/stateless Streamable HTTP.
 */
export async function handleMcpRequest(
  req: Request,
  store: ArtifactStore,
  baseUrl: string,
  uploads: UploadLinks,
  mediaSizeCap: number = DEFAULT_MEDIA_SIZE_CAP,
  liveBus?: LiveBus,
  generation?: GenerationOptions,
  search?: ArtifactSearch,
  renderScene?: SceneRenderer,
  scultaBuildLimitMs?: number
) {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  const server = new McpServer(
    { name: "aurora", version: "0.2.0" },
    { capabilities: { tools: {} } }
  );

  const pushTextTool = (
    name: string,
    title: string,
    description: string,
    valueField: "content" | "code",
    valueDescription: string,
    push: (input: {
      session_id: string;
      title: string;
      artifact_id?: string;
      session_title?: string;
      channel?: ChannelOptions;
    }) => Promise<PushResult>,
    channelParams = false
  ) => {
    // Shared shape: session/title/value + optional artifact_id/session_title;
    // response carries the preview deep link either way.
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: {
          session_id: z
            .string()
            .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "session_id: alphanumerics, dot, underscore, hyphen; max 128 chars"),
          title: z.string().min(1).describe("Human-visible artifact title"),
          [valueField]: z.string().min(1).describe(valueDescription),
          artifact_id: z
            .string()
            .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
            .optional()
            .describe("Replace an existing artifact in place when provided"),
          session_title: z
            .string()
            .optional()
            .describe("Session title, honored only when the session is created by this push"),
          ...(channelParams ? CHANNEL_INPUT_SCHEMA : {}),
        },
      },
      async (args) => {
        const { session_id, title, artifact_id, session_title, session_kind, retention_days } = args as {
          session_id: string;
          title: string;
          artifact_id?: string;
          session_title?: string;
          session_kind?: "channel";
          retention_days?: number;
        };
        let channel: ChannelOptions | undefined;
        if (channelParams) {
          const resolved = await resolveChannel(store, session_id, session_kind, retention_days);
          if (resolved.error) return toolError(resolved.error);
          channel = resolved.channel;
        }
        const result = await push({ ...(args as any), channel });
        // Thin live-update event: clients refetch content over HTTP.
        liveBus?.broadcast(artifactEvent(result));
        const { artifact, created } = result;
        const deep_link = `${baseUrl}${sessionPath(session_id)}`;
        const ch = channelSummary(result);
        const text = `${created ? "Pushed" : "Replaced"} artifact ${artifact.artifact_id} in session ${session_id}.${ch.text} Deep link: ${deep_link}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            session_id,
            artifact_id: artifact.artifact_id,
            created,
            ...ch.structured,
            deep_link,
          },
        };
      }
    );
  };

  pushTextTool(
    "push_markdown",
    "Push markdown artifact",
    "Push a markdown artifact to an aurora preview session. Creates the session implicitly on first push. Returns a deep link the human can open.",
    "content",
    "Markdown source",
    (input) => store.pushMarkdown(input as any),
    true
  );

  pushTextTool(
    "push_mermaid",
    "Push mermaid diagram",
    "Push a mermaid diagram (as source code) to an aurora preview session, rendered with the house dark theme. Creates the session implicitly on first push. Returns a deep link the human can open.",
    "code",
    "Mermaid diagram source (e.g. 'flowchart TD; A --> B')",
    (input) => store.pushMermaid(input as any)
  );

  registerMediaTool(server, "push_image", "image", store, baseUrl, mediaSizeCap, liveBus);
  registerMediaTool(server, "push_video", "video", store, baseUrl, mediaSizeCap, liveBus);
  registerMediaTool(server, "push_audio", "audio", store, baseUrl, mediaSizeCap, liveBus);

  // Generation tools are registered only when an OpenRouter API key is
  // configured (env var read once at server start, or injected via options).
  if (generation?.apiKey) {
    registerCreateImageTool(server, store, baseUrl, mediaSizeCap, liveBus, generation);
    // Speech needs at least one whitelisted speech model for a valid enum.
    if (modelIds(resolveWhitelist(generation).speech).length > 0) {
      registerCreateSpeechTool(server, store, baseUrl, mediaSizeCap, liveBus, generation);
    }
    // The music tool is synchronous; it only needs the whitelist to be
    // non-empty so the model enum is valid.
    if (modelIds(resolveWhitelist(generation).music).length > 0) {
      registerCreateMusicTool(server, store, baseUrl, mediaSizeCap, liveBus, generation);
    }
    // The video tool needs the boot-owned poller service (submit-and-notify);
    // it also needs at least one whitelisted video model for a valid enum.
    if (generation.videoService && modelIds(resolveWhitelist(generation).video).length > 0) {
      registerCreateVideoTool(server, store, baseUrl, mediaSizeCap, liveBus, generation);
    }
    // Job status lookup needs the boot-owned registry (video + image jobs).
    if (generation.jobRegistry) {
      registerCheckGenerationTool(server, baseUrl, generation);
    }
  }

  server.registerTool(
    "push_chart",
    {
      title: "Push chart artifact",
      description:
        'Push a data chart rendered with aurora\'s house theme. chart_type is one of ' +
        CHART_TYPES.join("|") +
        '. data must match the per-type contract: pie → {kind:"pie", points:[{label,value}]}; bar/column → {kind:"categorical", categories:[string], series:[{name, values:[number]}]}; line/area → {kind:"line", x:[string|number], series:[{name, values:[number]}]}; scatter → {kind:"scatter", series:[{name, points:[[x,y]]}]}. Agents never send raw chart-lib specs. ' +
        PUSH_UI_CROSS_GUIDANCE,
      inputSchema: {
        session_id: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "session_id: alphanumerics, dot, underscore, hyphen; max 128 chars"),
        title: z.string().min(1).describe("Human-visible artifact title"),
        chart_type: z.enum(CHART_TYPES).describe("Chart kind aurora renders under its house theme"),
        data: chartPushSchema.shape.data.describe(
          'Typed data contract; the `kind` field must match chart_type (categorical for bar/column, line for line/area)'
        ),
        artifact_id: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
          .optional()
          .describe("Replace an existing artifact in place when provided"),
        session_title: z
          .string()
          .optional()
          .describe("Session title, honored only when the session is created by this push"),
      },
    },
    async ({ session_id, title, chart_type, data, artifact_id, session_title }) => {
      const contractError = chartContractError(chart_type, data);
      if (contractError) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: contractError }],
        };
      }
      const result = await store.pushChart({
        session_id,
        title,
        chart_type,
        data,
        artifact_id,
        session_title,
      });
      // Thin live-update event: clients refetch content over HTTP.
      liveBus?.broadcast(artifactEvent(result));
      const { artifact, created } = result;
      const deep_link = `${baseUrl}${sessionPath(session_id)}`;
      const text = `${created ? "Pushed" : "Replaced"} chart artifact ${artifact.artifact_id} in session ${session_id}. Deep link: ${deep_link}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          session_id,
          artifact_id: artifact.artifact_id,
          created,
          deep_link,
        },
      };
    }
  );

  registerPushUiTool(server, store, baseUrl, liveBus);
  registerPushAssetTool(server, store, baseUrl, mediaSizeCap, liveBus, uploads, scultaBuildLimitMs);
  registerPushSceneTool(server, store, baseUrl, liveBus, renderScene !== undefined, mediaSizeCap);
  if (renderScene) registerRenderSceneTool(server, store, renderScene);

  registerReadTools(server, store, baseUrl);
  if (search) registerSearchTool(server, store, baseUrl, search);

  await server.connect(transport);
  try {
    const res = await transport.handleRequest(req);
    // Stateless mode: the transport must not be closed before its response
    // body (often an SSE stream) is fully written. Buffer the body here and
    // re-emit it as a plain Response so the route handler can return it safely.
    const body = res.body ? await res.text() : null;
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  } finally {
    await transport.close();
    await server.close();
  }
}
