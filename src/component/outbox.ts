import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server.js";
import { isReply } from "./pipeline.js";
import { credentials, MISSING_SENDER_ERROR, sendFields } from "./schema.js";

/**
 * The outbound half: a durable outbox, one row per action.
 *
 * A row's id is its idempotency key. Its request sends it as the
 * `Idempotency-Key` header, and every retry of the row reuses it. So when a request succeeded but its response was lost, the retry
 * gets the original result back instead of sending the message a second time.
 */

const MAX_ATTEMPTS = 5;
const BASE_RETRY_DELAY_MS = 1000;
const RETRY_BACKOFF_FACTOR = 4;
// When `recover` first looks at an attempt, and how often after that while
// the attempt still runs. An attempt is one request, which the Photon client
// abandons after 30 s, so a healthy attempt has settled by the first look.
const RECOVER_DELAY_MS = 60_000;

const turnIsLive = async (
  ctx: MutationCtx,
  turnId: Id<"turns"> | undefined
): Promise<boolean> => {
  if (!turnId) {
    // A send with no turn (e.g. a proactive outbound message) is never
    // subject to conversational cancellation.
    return true;
  }
  const record = await ctx.db.get("turns", turnId);
  return record?.status === "live";
};

/** Keep the single `config` row in step with the credentials the app passed. */
const saveConfig = async (
  ctx: MutationCtx,
  config: Infer<typeof credentials>
): Promise<void> => {
  const existing = await ctx.db.query("config").unique();
  if (!existing) {
    await ctx.db.insert("config", config);
    return;
  }
  if (
    existing.projectId !== config.projectId ||
    existing.apiKey !== config.apiKey ||
    existing.baseUrl !== config.baseUrl
  ) {
    await ctx.db.replace("config", existing._id, config);
  }
};

/**
 * Schedule a new row's claim. A reply queued behind one that has not settled
 * waits instead, keeping its `pacingMs` for `sendNextReply`. Read receipts,
 * typing, reactions and deletions are never held back.
 */
const scheduleClaim = async (
  ctx: MutationCtx,
  rowId: Id<"outbox">,
  args: Pick<Doc<"outbox">, "kind" | "content" | "pacingMs">,
  priorForTurn: Doc<"outbox">[]
): Promise<void> => {
  const previous = isReply(args)
    ? priorForTurn.filter(isReply).at(-1)
    : undefined;
  if (previous?.status === "pending" || previous?.status === "sending") {
    if (args.pacingMs) {
      await ctx.db.patch("outbox", rowId, { pacingMs: args.pacingMs });
    }
    return;
  }
  const jobId = await ctx.scheduler.runAfter(
    previous ? (args.pacingMs ?? 0) : 0,
    internal.outbox.claim,
    { rowId }
  );
  await ctx.db.patch("outbox", rowId, { jobId });
};

/**
 * Once a reply settles, send the next reply its turn queued behind it,
 * `pacingMs` later.
 */
const sendNextReply = async (
  ctx: MutationCtx,
  row: Doc<"outbox">
): Promise<void> => {
  if (!(row.turnId && isReply(row))) {
    return;
  }
  const next = (
    await ctx.db
      .query("outbox")
      .withIndex("by_turnId", (q) => q.eq("turnId", row.turnId))
      .collect()
  ).find(
    (other) =>
      other.status === "pending" && other.jobId === undefined && isReply(other)
  );
  if (!next) {
    return;
  }
  const jobId = await ctx.scheduler.runAfter(
    next.pacingMs ?? 0,
    internal.outbox.claim,
    { rowId: next._id }
  );
  await ctx.db.patch("outbox", next._id, { jobId });
};

/**
 * Queue one outbound action, unless its turn has been superseded. A turn's
 * replies go out one at a time, in order, each at least `pacingMs` after the
 * one before.
 */
export const enqueue = mutation({
  args: {
    ...sendFields,
    turnId: v.optional(v.id("turns")),
    pacingMs: v.optional(v.number()),
    // Photon API credentials. Given `projectId` and `apiKey`, the three
    // together replace the stored ones when different, so an omitted `baseUrl`
    // clears the stored one; without them, the stored ones are used.
    ...credentials.partial().fields,
  },
  returns: v.object({
    queued: v.boolean(),
    idempotencyKey: v.optional(v.string()),
    reason: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    if (args.projectId !== undefined && args.apiKey !== undefined) {
      await saveConfig(ctx, {
        projectId: args.projectId,
        apiKey: args.apiKey,
        baseUrl: args.baseUrl,
      });
    }

    if (!(await turnIsLive(ctx, args.turnId))) {
      return { queued: false, reason: "turn-cancelled" };
    }

    const priorForTurn =
      args.turnId && isReply(args)
        ? await ctx.db
            .query("outbox")
            .withIndex("by_turnId", (q) => q.eq("turnId", args.turnId))
            .collect()
        : [];

    const rowId = await ctx.db.insert("outbox", {
      spaceId: args.spaceId,
      turnId: args.turnId,
      kind: args.kind,
      content: args.content,
      parentMessageId: args.parentMessageId,
      email: args.email,
      telegram: args.telegram,
      status: "pending" as const,
      attempts: 0,
      queuedAt: Date.now(),
    });
    await scheduleClaim(ctx, rowId, args, priorForTurn);

    return { queued: true, idempotencyKey: rowId };
  },
});

const requiresSender = (kind: Doc<"outbox">["kind"]): boolean =>
  kind !== "markMessageRead";

const loadSpaceSenderId = async (
  ctx: Pick<QueryCtx, "db">,
  spaceId: string
): Promise<string | undefined> => {
  const space = await ctx.db
    .query("spaces")
    .withIndex("by_spaceId", (q) => q.eq("spaceId", spaceId))
    .unique();
  return space?.senderId;
};

/**
 * Take one pending row and hand it to `transport.execute`, with `recover` to
 * follow up in case the action stops before settling it.
 *
 * Only the row id is scheduled: the action reads the row and the credentials
 * itself (`loadJob`), so the API key never appears in a scheduled function's
 * arguments.
 */
export const claim = internalMutation({
  args: { rowId: v.id("outbox") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get("outbox", args.rowId);
    if (row?.status !== "pending") {
      return null;
    }

    const attempt = row.attempts + 1;
    let senderId = row.senderId;
    // Freeze the space's sender once so retries carry the same sender under
    // this row's idempotency key. `markMessageRead` works without a sender,
    // so only look one up on its first attempt — otherwise a space learning a
    // sender mid-retry would add `actorId` on attempt 2.
    if (
      senderId === undefined &&
      (requiresSender(row.kind) || row.attempts === 0)
    ) {
      senderId = await loadSpaceSenderId(ctx, row.spaceId);
    }

    if (requiresSender(row.kind) && !senderId) {
      await ctx.db.patch("outbox", row._id, {
        status: "failed" as const,
        attempts: attempt,
        lastError: MISSING_SENDER_ERROR,
      });
      await sendNextReply(ctx, row);
      return null;
    }

    await ctx.db.patch("outbox", row._id, {
      status: "sending" as const,
      attempts: attempt,
      ...(row.senderId === undefined && senderId !== undefined
        ? { senderId }
        : {}),
    });
    const jobId = await ctx.scheduler.runAfter(0, internal.transport.execute, {
      rowId: row._id,
    });
    await ctx.scheduler.runAfter(RECOVER_DELAY_MS, internal.outbox.recover, {
      rowId: row._id,
      attempt,
      jobId,
    });
    return null;
  },
});

/** Everything `transport.execute` needs for one row. */
export const loadJob = internalQuery({
  args: { rowId: v.id("outbox") },
  returns: v.union(
    v.null(),
    v.object({
      ...sendFields,
      idempotencyKey: v.string(),
      senderId: v.optional(v.string()),
      config: v.union(v.null(), credentials),
    })
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db.get("outbox", args.rowId);
    if (!row) {
      return null;
    }
    // Frozen on `claim`; only an in-flight row claimed just before this
    // release deployed lacks `row.senderId` and falls back to `spaces`.
    const senderId =
      row.senderId === undefined && requiresSender(row.kind)
        ? await loadSpaceSenderId(ctx, row.spaceId)
        : row.senderId;
    const config = await ctx.db.query("config").unique();
    return {
      spaceId: row.spaceId,
      idempotencyKey: row._id,
      kind: row.kind,
      content: row.content,
      parentMessageId: row.parentMessageId,
      email: row.email,
      telegram: row.telegram,
      senderId,
      config: config
        ? {
            projectId: config.projectId,
            apiKey: config.apiKey,
            baseUrl: config.baseUrl,
          }
        : null,
    };
  },
});

/**
 * After a failed attempt, retry the row with backoff, or fail it when the
 * error is final or the attempts are used up.
 */
const retryOrFail = async (
  ctx: MutationCtx,
  row: Doc<"outbox">,
  failure: { error?: string; retryable?: boolean }
): Promise<void> => {
  const exhausted = row.attempts >= MAX_ATTEMPTS;
  if (exhausted || failure.retryable === false) {
    await ctx.db.patch("outbox", row._id, {
      status: "failed" as const,
      ...(failure.error === undefined ? {} : { lastError: failure.error }),
    });
    await sendNextReply(ctx, row);
    return;
  }

  const delay = BASE_RETRY_DELAY_MS * RETRY_BACKOFF_FACTOR ** row.attempts;
  const jobId = await ctx.scheduler.runAfter(delay, internal.outbox.claim, {
    rowId: row._id,
  });
  await ctx.db.patch("outbox", row._id, {
    status: "pending" as const,
    jobId,
    ...(failure.error === undefined ? {} : { lastError: failure.error }),
  });
};

/** Record the API's verdict for one row; retries with backoff on failure. */
export const settle = internalMutation({
  args: {
    rowId: v.id("outbox"),
    ok: v.boolean(),
    messageId: v.optional(v.string()),
    error: v.optional(v.string()),
    retryable: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get("outbox", args.rowId);
    if (!row) {
      return null;
    }
    if (args.ok) {
      await ctx.db.patch("outbox", row._id, {
        status: "sent" as const,
        sentAt: Date.now(),
        ...(args.messageId === undefined ? {} : { messageId: args.messageId }),
      });
      await sendNextReply(ctx, row);
      return null;
    }

    await retryOrFail(ctx, row, args);
    return null;
  },
});

/**
 * Retry an attempt whose `transport.execute` stopped before settling it.
 *
 * Convex does not retry an action that fails, for example when `runQuery` or
 * `runMutation` throws, so without this the row would stay `sending` and never
 * go out. While the action is still pending or running, look again later.
 */
export const recover = internalMutation({
  args: {
    rowId: v.id("outbox"),
    attempt: v.number(),
    jobId: v.id("_scheduled_functions"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get("outbox", args.rowId);
    if (row?.status !== "sending" || row.attempts !== args.attempt) {
      return null;
    }
    const job = await ctx.db.system.get(args.jobId);
    if (job?.state.kind === "pending" || job?.state.kind === "inProgress") {
      await ctx.scheduler.runAfter(
        RECOVER_DELAY_MS,
        internal.outbox.recover,
        args
      );
      return null;
    }
    const reason = job?.state.kind === "failed" ? `: ${job.state.error}` : "";
    await retryOrFail(ctx, row, {
      error: `transport.execute stopped before settling the row${reason}`,
    });
    return null;
  },
});

const outboxRow = v.object({
  idempotencyKey: v.string(),
  kind: v.string(),
  status: v.string(),
  attempts: v.number(),
  queuedAt: v.number(),
  sentAt: v.optional(v.number()),
  messageId: v.optional(v.string()),
  lastError: v.optional(v.string()),
});

const toOutboxRow = (row: Doc<"outbox">) => ({
  idempotencyKey: row._id,
  kind: row.kind,
  status: row.status,
  attempts: row.attempts,
  queuedAt: row.queuedAt,
  sentAt: row.sentAt,
  messageId: row.messageId,
  lastError: row.lastError,
});

/**
 * Recent outbox rows for a space, newest last — delivery status and the
 * failure audit trail.
 */
export const list = query({
  args: { spaceId: v.string(), limit: v.optional(v.number()) },
  returns: v.array(outboxRow),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("outbox")
      .withIndex("by_spaceId_and_queuedAt", (q) =>
        q.eq("spaceId", args.spaceId)
      )
      .order("desc")
      .take(args.limit ?? 50);
    return rows.reverse().map(toOutboxRow);
  },
});
