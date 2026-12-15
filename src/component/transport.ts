import {
  ApiError,
  ApiVersionError,
  ResponseValidationError,
  TransportError,
} from "@photon-ai/api";
import { Photon } from "@photon-ai/api/2026-07-01";
import type { FunctionReturnType } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import { internalAction } from "./_generated/server.js";
import { MISSING_SENDER_ERROR } from "./schema.js";

/**
 * Carries out one outbox row against the Photon API.
 *
 * Runs in Convex's default runtime: `@photon-ai/api` speaks HTTP through
 * `fetch`, so no `"use node"` action is needed.
 */

type Job = NonNullable<FunctionReturnType<typeof internal.outbox.loadJob>>;

/** What `outbox.settle` records for a row. */
interface Outcome {
  error?: string;
  messageId?: string;
  ok: boolean;
  retryable?: boolean;
}

const ACCEPTED_STATUS = 202;
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429]);
const MIN_SERVER_ERROR_STATUS = 500;
/** A `409` while an earlier attempt with the same key is still running. */
const IN_PROGRESS_CODE = "IDEMPOTENCY_REQUEST_IN_PROGRESS";
/** What `setSpaceTyping` sends: the agent starts typing. */
const TYPING = { type: "typing", active: true } as const;

/** Not sent, and retrying cannot help. */
const fail = (error: string): Outcome => ({
  ok: false,
  error,
  retryable: false,
});

/**
 * Settle a returned Message. A Message the client does not recognise comes
 * back wrapped as `{ platform: "UNKNOWN", raw }`, with its fields under `raw`.
 * One that does not match the client's schema comes back as far as the
 * schema allows, so its `id` and `status` are still read.
 */
const settleMessage = (message: unknown): Outcome => {
  interface Fields {
    failure?: { code?: unknown };
    id?: unknown;
    status?: unknown;
  }
  const fields = message as Fields & { platform?: unknown; raw?: Fields };
  const source = fields.platform === "UNKNOWN" ? (fields.raw ?? {}) : fields;
  if (source.status === "failed") {
    const code = source.failure?.code;
    return fail(
      `message status is failed${typeof code === "string" ? `: ${code}` : ""}`
    );
  }
  return {
    ok: true,
    ...(typeof source.id === "string" ? { messageId: source.id } : {}),
  };
};

const problemCode = (body: unknown): string | undefined => {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

/**
 * The HTTP error behind a request refused for its API date. The client throws
 * `400 INVALID_API_VERSION` and `410 RETIRED_API_VERSION` as an
 * `ApiVersionError`, which is not an `ApiError`, and keeps the `ApiError` as
 * its origin.
 */
const httpError = (error: unknown): unknown =>
  error instanceof ApiVersionError && error.origin.kind === "http"
    ? error.origin.error
    : error;

/** Settle a thrown error: retry only what another attempt can fix. */
const settleError = (thrown: unknown): Outcome => {
  const error = httpError(thrown);
  if (
    error instanceof ResponseValidationError &&
    error.status === ACCEPTED_STATUS
  ) {
    // The API accepted the request; only its body could not be read, for
    // example as JSON.
    return { ok: true };
  }
  if (error instanceof ApiError) {
    const code = problemCode(error.body);
    const summary = `${error.status}${code ? ` ${code}` : ""}: ${error.message}`;
    return {
      ok: false,
      error: summary,
      retryable:
        RETRYABLE_STATUSES.has(error.status) ||
        error.status >= MIN_SERVER_ERROR_STATUS ||
        code === IN_PROGRESS_CODE,
    };
  }
  if (error instanceof TransportError) {
    return { ok: false, error: error.message, retryable: true };
  }
  return fail(error instanceof Error ? error.message : String(error));
};

const run = async (job: Job): Promise<Outcome> => {
  if (!job.config) {
    return fail("no Photon API credentials: pass projectId and apiKey");
  }
  // Created per run, so the client picks up the current `fetch`. Retries are
  // the outbox's job, so the client's own are off.
  const photon = new Photon({
    baseUrl: job.config.baseUrl,
    headers: { Authorization: `Bearer ${job.config.apiKey}` },
    retry: false,
  });
  const id = job.config.projectId;
  try {
    if (job.kind === "markMessageRead") {
      // Photon keeps read state per space, so this marks everything received
      // in it so far read. It answers with no body: 202, or 204 when nothing
      // was unread. Without a sender, Photon picks the agent from the space.
      await photon.projects.markSpaceRead({
        path: { id, spaceId: job.spaceId },
        ...(job.senderId ? { query: { actorId: job.senderId } } : {}),
        headers: { idempotencyKey: job.idempotencyKey },
      });
      return { ok: true };
    }
    // Sending and typing both act as the agent's own user in the space.
    if (!job.senderId) {
      return fail(MISSING_SENDER_ERROR);
    }
    return settleMessage(
      await photon.projects.sendMessage({
        path: { id },
        headers: { idempotencyKey: job.idempotencyKey },
        body: {
          spaceId: job.spaceId,
          senderId: job.senderId,
          content: job.kind === "setSpaceTyping" ? TYPING : job.content,
          parentMessageId: job.parentMessageId,
          email: job.email,
          telegram: job.telegram,
        },
      })
    );
  } catch (error) {
    return settleError(error);
  }
};

export const execute = internalAction({
  args: { rowId: v.id("outbox") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const job = await ctx.runQuery(internal.outbox.loadJob, args);
    if (!job) {
      return null;
    }
    await ctx.runMutation(internal.outbox.settle, {
      rowId: args.rowId,
      ...(await run(job)),
    });
    return null;
  },
});
