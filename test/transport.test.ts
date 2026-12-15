import type { FunctionArgs } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PhotonComponent } from "../src/client/index.js";
import { api, internal } from "../src/component/_generated/api.js";
import type { ComponentApi } from "../src/component/_generated/component.js";
import type { Id } from "../src/component/_generated/dataModel.js";
import schema from "../src/component/schema.js";
import {
  AGENT_ID,
  API_KEY,
  dispatched,
  failed,
  fakeFetch,
  json,
  PROJECT_ID,
  receivedMessage,
  SPACE_ID,
  settle,
} from "./fixtures.js";

/**
 * The send path: `outbox.enqueue` → `claim` → `transport.execute` →
 * `settle`, against a stubbed `fetch`. `@photon-ai/api` reads
 * `globalThis.fetch` when a client is created, and `transport.execute`
 * creates one per run, so stubbing before the run is enough.
 */

const modules = import.meta.glob("../src/component/**/*.ts");
const setup = () => convexTest(schema, modules);

const BASE_URL = "https://api.example.invalid";
const credentials = {
  projectId: PROJECT_ID,
  apiKey: API_KEY,
  baseUrl: BASE_URL,
};
const MESSAGE_ID = "pho_msg_00000000000000000000000001";
const MISSING_CREDENTIALS = /PHOTON_PROJECT_ID and PHOTON_API_KEY/;
const text = { type: "text", format: "plain", text: "echo: Hello" } as const;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Stub the Photon API with scripted responses. */
const stubApi = (...responses: (() => Response)[]) => {
  const stub = fakeFetch(...responses);
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
};

/** Deliver one received message to the component. */
const receive = (
  t: ReturnType<typeof setup>,
  overrides: Record<string, unknown> = {}
) =>
  t.mutation(api.inbound.enqueue, {
    spaceId: SPACE_ID,
    messageId: MESSAGE_ID,
    platform: "imessage",
    message: receivedMessage(),
    senderId: AGENT_ID,
    kind: "direct",
    ...overrides,
  });

/** Deliver one received message and start its turn; returns the turn id. */
const startTurn = async (
  t: ReturnType<typeof setup>,
  overrides: Record<string, unknown> = {}
): Promise<Id<"turns">> => {
  await receive(t, overrides);
  await settle(t);
  return (await t.run(async (ctx) => {
    const row = await ctx.db
      .query("inbound")
      .withIndex("by_messageId", (q) =>
        q.eq("messageId", String(overrides.messageId ?? MESSAGE_ID))
      )
      .unique();
    return row?.turnId;
  })) as Id<"turns">;
};

/** A received message in `collapse` mode. */
const collapse = (messageId = MESSAGE_ID) => ({
  messageId,
  message: receivedMessage({ id: messageId }),
  mode: "collapse" as const,
});

/**
 * Queue an outbound action, a `sendMessage` unless `send` says otherwise,
 * with the test credentials.
 */
const queue = (
  t: ReturnType<typeof setup>,
  send: Partial<FunctionArgs<typeof api.outbox.enqueue>>
) =>
  t.mutation(api.outbox.enqueue, {
    spaceId: SPACE_ID,
    kind: "sendMessage" as const,
    ...credentials,
    ...send,
  });

const outbox = async (t: ReturnType<typeof setup>) =>
  await t.query(api.outbox.list, { spaceId: SPACE_ID });

/** A client whose ctx runs the component's own functions in `t`. */
const client = (
  t: ReturnType<typeof setup>,
  options: ConstructorParameters<typeof PhotonComponent>[1]
) => {
  const photon = new PhotonComponent(api as unknown as ComponentApi, options);
  const ctx = {
    runMutation: (reference: unknown, args: unknown) =>
      t.mutation(reference as typeof api.outbox.enqueue, args as never),
  } as unknown as Parameters<PhotonComponent["sendMessage"]>[0];
  return { photon, ctx };
};

describe("requests", () => {
  it.each([
    ["a plain message", {}, {}],
    [
      "a reply",
      { parentMessageId: MESSAGE_ID },
      { parentMessageId: MESSAGE_ID },
    ],
    [
      "an email",
      {
        email: {
          subject: "Re: Hello",
          cc: [{ address: "cc@example.invalid" }],
        },
      },
      {
        email: {
          subject: "Re: Hello",
          cc: [{ address: "cc@example.invalid" }],
        },
      },
    ],
    [
      "a Telegram message",
      { telegram: { richMessage: false } },
      { telegram: { richMessage: false } },
    ],
  ])("sends %s as sendMessage", async (_, extra, expectedExtra) => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    const turnId = await startTurn(t);

    const queued = await queue(t, { turnId, content: text, ...extra });
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    expect(photonApi.requests[0]).toMatchObject({
      url: `${BASE_URL}/v1/projects/${PROJECT_ID}/messages`,
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "idempotency-key": queued.idempotencyKey,
        "photon-version": "2026-07-01",
      },
    });
    expect(photonApi.requests[0]?.body).toEqual({
      spaceId: SPACE_ID,
      senderId: AGENT_ID,
      content: text,
      ...expectedExtra,
    });
  });

  it.each([
    ["202", 202],
    ["204 (nothing was unread)", 204],
  ])(
    "marks the space read and records an empty %s as sent",
    async (_, status) => {
      const t = setup();
      const photonApi = stubApi(() => new Response(null, { status }));
      const turnId = await startTurn(t);

      const queued = await queue(t, { turnId, kind: "markMessageRead" });
      await settle(t);

      expect(photonApi.requests).toHaveLength(1);
      expect(photonApi.requests[0]).toMatchObject({
        url: `${BASE_URL}/v1/projects/${PROJECT_ID}/spaces/${SPACE_ID}/read?actorId=${AGENT_ID}`,
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "idempotency-key": queued.idempotencyKey,
          "photon-version": "2026-07-01",
        },
        body: undefined,
      });
      const [row] = await outbox(t);
      expect(row).toMatchObject({ status: "sent", attempts: 1 });
      expect(row).not.toHaveProperty("messageId");
    }
  );

  it("marks the space read without actorId while the space has no sender", async () => {
    const t = setup();
    const photonApi = stubApi(() => new Response(null, { status: 202 }));

    // Nothing received yet, so neither a turn nor the agent's user is known.
    await queue(t, { kind: "markMessageRead" });
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    expect(photonApi.requests[0]?.url).toBe(
      `${BASE_URL}/v1/projects/${PROJECT_ID}/spaces/${SPACE_ID}/read`
    );
    expect((await outbox(t))[0]).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("sets typing in the space with sendMessage", async () => {
    const typing = { type: "typing", active: true };
    const t = setup();
    const photonApi = stubApi(json(202, dispatched({ content: typing })));
    const turnId = await startTurn(t);
    const { photon, ctx } = client(t, credentials);

    const queued = await photon.setSpaceTyping(ctx, {
      spaceId: SPACE_ID,
      turnId,
    });
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    expect(photonApi.requests[0]).toMatchObject({
      url: `${BASE_URL}/v1/projects/${PROJECT_ID}/messages`,
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "idempotency-key": queued.idempotencyKey,
        "photon-version": "2026-07-01",
      },
    });
    expect(photonApi.requests[0]?.body).toEqual({
      spaceId: SPACE_ID,
      senderId: AGENT_ID,
      content: typing,
    });
    expect((await outbox(t))[0]).toMatchObject({
      status: "sent",
      messageId: "pho_msg_00000000000000000000000009",
    });
  });
});

describe("responses", () => {
  const sendOnce = async (...responses: (() => Response)[]) => {
    const t = setup();
    const photonApi = stubApi(...responses);
    await queue(t, { turnId: await startTurn(t), content: text });
    await settle(t);
    return { photonApi, rows: await outbox(t) };
  };

  it("records the Message id of an accepted send", async () => {
    const { rows } = await sendOnce(json(202, dispatched()));
    expect(rows[0]).toMatchObject({
      status: "sent",
      attempts: 1,
      messageId: "pho_msg_00000000000000000000000009",
    });
  });

  it("treats a replayed 202 as sent", async () => {
    const { rows } = await sendOnce(
      json(202, dispatched(), { "idempotent-replayed": "true" })
    );
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("treats a 202 that does not match the schema as sent", async () => {
    const { rows } = await sendOnce(json(202, { unexpected: true }));
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 1 });
    expect(rows[0]).not.toHaveProperty("messageId");
  });

  it("treats a 202 whose body is not JSON as sent", async () => {
    const { rows } = await sendOnce(
      () =>
        new Response("accepted", {
          status: 202,
          headers: { "content-type": "application/json" },
        })
    );
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 1 });
    expect(rows[0]).not.toHaveProperty("messageId");
  });

  it("records the Message id of a 202 that does not match the schema", async () => {
    const { rows } = await sendOnce(json(202, dispatched({ createdAt: 1 })));
    expect(rows[0]).toMatchObject({
      status: "sent",
      attempts: 1,
      messageId: "pho_msg_00000000000000000000000009",
    });
  });

  it("fails a 202 that does not match the schema when its Message status is failed", async () => {
    const { photonApi, rows } = await sendOnce(
      json(202, failed({ createdAt: 1 }))
    );
    expect(photonApi.requests).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", attempts: 1 });
    expect(rows[0]?.lastError).toContain("MESSAGE_REJECTED");
  });

  it("fails a 202 whose Message status is failed, without retrying", async () => {
    const { photonApi, rows } = await sendOnce(json(202, failed()));
    expect(photonApi.requests).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", attempts: 1 });
    expect(rows[0]?.lastError).toContain("MESSAGE_REJECTED");
  });

  it("reads a Message the client cannot recognise from raw", async () => {
    // A Telegram reaction comes back as `reaction`, which 0.13.0's Telegram
    // content does not include: the client wraps it as UNKNOWN.
    const reaction = { type: "reaction", reaction: "👍" };
    const t = setup();
    stubApi(json(202, dispatched({ platform: "telegram", content: reaction })));
    const turnId = await startTurn(t, { platform: "telegram" });
    await queue(t, { turnId, content: reaction, parentMessageId: MESSAGE_ID });
    await settle(t);

    expect((await outbox(t))[0]).toMatchObject({
      status: "sent",
      attempts: 1,
      messageId: "pho_msg_00000000000000000000000009",
    });
  });

  it("fails an unrecognised Message whose raw status is failed", async () => {
    // 0.13.0 reads an iMessage reaction, but `message.delete` is not iMessage
    // content in it, so this one is wrapped too.
    const { rows } = await sendOnce(
      json(202, failed({ content: { type: "message.delete" } }))
    );
    expect(rows[0]).toMatchObject({ status: "failed", attempts: 1 });
  });

  it.each([
    ["sendMessage", 422, "VALIDATION_FAILED"],
    ["sendMessage", 409, "SPACE_NOT_SENDABLE"],
    ["markMessageRead", 422, "OPERATION_UNAVAILABLE"],
    ["setSpaceTyping", 422, "OPERATION_UNAVAILABLE"],
    ["sendMessage", 400, "INVALID_API_VERSION"],
    ["markMessageRead", 410, "RETIRED_API_VERSION"],
  ] as const)("does not retry %s after %i %s", async (kind, status, code) => {
    const t = setup();
    const photonApi = stubApi(json(status, { code, status, detail: "nope" }));
    const turnId = await startTurn(t);

    await queue(t, {
      turnId,
      kind,
      ...(kind === "sendMessage" ? { content: text } : {}),
    });
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    const [row] = await outbox(t);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row?.lastError).toContain(`${status} ${code}`);
  });

  it.each([
    ["429", json(429, { code: "RATE_LIMITED", status: 429 })],
    ["503", json(503, { code: "SERVICE_UNAVAILABLE", status: 503 })],
    [
      "409 IDEMPOTENCY_REQUEST_IN_PROGRESS",
      json(409, { code: "IDEMPOTENCY_REQUEST_IN_PROGRESS", status: 409 }),
    ],
    [
      "a network error",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("retries after %s with the same idempotency key", async (_, first) => {
    const { photonApi, rows } = await sendOnce(first, json(202, dispatched()));

    expect(photonApi.requests).toHaveLength(2);
    const [one, two] = photonApi.requests;
    expect(two?.headers["idempotency-key"]).toBe(
      one?.headers["idempotency-key"]
    );
    expect(rows[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("gives up after five attempts", async () => {
    const { photonApi, rows } = await sendOnce(
      json(503, { code: "SERVICE_UNAVAILABLE", status: 503 })
    );
    expect(photonApi.requests).toHaveLength(5);
    expect(rows[0]).toMatchObject({ status: "failed", attempts: 5 });
  });
});

describe("recovery", () => {
  /** Run the scheduled functions that are due now, not the later ones. */
  const runDue = async (t: ReturnType<typeof setup>): Promise<void> => {
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();
  };

  it("retries an attempt whose action failed before settling it", async () => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    await queue(t, { turnId: await startTurn(t), content: text });
    // A second config row makes `loadJob` throw, so `transport.execute` fails
    // before it reaches `settle`.
    const extra = await t.run(
      async (ctx) => await ctx.db.insert("config", credentials)
    );

    await runDue(t); // claim
    // convex-test logs the failed action.
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await runDue(t); // transport.execute
    logged.mockRestore();
    expect((await outbox(t))[0]).toMatchObject({
      status: "sending",
      attempts: 1,
    });

    await t.run(async (ctx) => await ctx.db.delete("config", extra));
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    const [row] = await outbox(t);
    expect(row).toMatchObject({ status: "sent", attempts: 2 });
    expect(row?.lastError).toContain(
      "transport.execute stopped before settling the row"
    );
  });

  it("leaves an attempt alone while its action has not finished", async () => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    await queue(t, { turnId: await startTurn(t), content: text });
    await runDue(t); // claim

    // `recover` looks while `transport.execute` is still pending.
    const recover = (
      await t.run(
        async (ctx) =>
          await ctx.db.system.query("_scheduled_functions").collect()
      )
    ).find((job) => job.name.includes("recover"));
    expect(recover).toBeDefined();
    await t.mutation(internal.outbox.recover, recover?.args[0]);
    expect((await outbox(t))[0]).toMatchObject({
      status: "sending",
      attempts: 1,
    });

    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    expect((await outbox(t))[0]).toMatchObject({ status: "sent", attempts: 1 });
  });
});

describe("credentials", () => {
  const config = async (t: ReturnType<typeof setup>) =>
    await t.run(async (ctx) => await ctx.db.query("config").collect());

  it("keeps one config row, updated when the credentials change", async () => {
    const t = setup();
    stubApi(json(202, dispatched()));
    const turnId = await startTurn(t);

    const first = client(t, credentials);
    await first.photon.sendMessage(first.ctx, {
      spaceId: SPACE_ID,
      turnId,
      content: text,
    });
    await first.photon.markMessageRead(first.ctx, {
      spaceId: SPACE_ID,
      turnId,
    });
    expect(await config(t)).toMatchObject([credentials]);
    expect(await config(t)).toHaveLength(1);

    // No base URL from the shell either: the stored one must be cleared.
    vi.stubEnv("PHOTON_BASE_URL", undefined);
    const rotated = client(t, {
      projectId: PROJECT_ID,
      apiKey: "pho_sk_rotated",
    });
    await rotated.photon.sendMessage(rotated.ctx, {
      spaceId: SPACE_ID,
      turnId,
      content: text,
    });
    const rows = await config(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      projectId: PROJECT_ID,
      apiKey: "pho_sk_rotated",
    });
    expect(rows[0]).not.toHaveProperty("baseUrl");
  });

  it.each([
    ["apiKey", { projectId: PROJECT_ID }],
    ["projectId", { apiKey: API_KEY }],
  ])("throws without %s instead of queueing", async (_, options) => {
    vi.stubEnv("PHOTON_PROJECT_ID", "");
    vi.stubEnv("PHOTON_API_KEY", "");
    const t = setup();
    const { photon, ctx } = client(t, options);

    await expect(
      photon.sendMessage(ctx, { spaceId: SPACE_ID, content: text })
    ).rejects.toThrow(MISSING_CREDENTIALS);
    await expect(
      photon.markMessageRead(ctx, { spaceId: SPACE_ID, turnId: "turn-1" })
    ).rejects.toThrow(MISSING_CREDENTIALS);
    await expect(
      photon.setSpaceTyping(ctx, { spaceId: SPACE_ID })
    ).rejects.toThrow(MISSING_CREDENTIALS);
    expect(await outbox(t)).toHaveLength(0);
  });

  it("fails a job without a request when no credentials were ever stored", async () => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    const turnId = await startTurn(t);

    await t.mutation(api.outbox.enqueue, {
      spaceId: SPACE_ID,
      turnId,
      kind: "sendMessage" as const,
      content: text,
    });
    await settle(t);

    expect(photonApi.requests).toHaveLength(0);
    expect((await outbox(t))[0]).toMatchObject({
      status: "failed",
      attempts: 1,
    });
  });
});

describe.each([
  [
    "a reaction",
    {
      content: { type: "reaction", reaction: "👍" },
      parentMessageId: MESSAGE_ID,
    },
  ],
  [
    // 0.7.0 takes a reaction back with `message.delete` on the reaction's own
    // message, where 0.6.0 sent the reaction again with `action: "remove"`.
    "taking a reaction back",
    {
      content: { type: "message.delete" },
      parentMessageId: "pho_msg_00000000000000000000000003",
    },
  ],
  [
    // 0.12.0 shows typing with `typing` content, which apps can also send
    // themselves.
    "sending typing",
    { content: { type: "typing", active: true } },
  ],
])("%s", (_, react) => {
  it("does not answer the turn, so a superseded turn carries its messages", async () => {
    const t = setup();
    stubApi(json(202, dispatched({ content: react.content })));
    const turnId = await startTurn(t, collapse("m1"));

    await queue(t, { turnId, ...react });
    await settle(t);
    expect((await outbox(t))[0]?.status).toBe("sent");
    await t.mutation(api.pipeline.completeTurn, { spaceId: SPACE_ID, turnId });

    await receive(t, collapse("m2"));

    const carried = await t.run(
      async (ctx) => await ctx.db.query("carried").collect()
    );
    expect(carried.map((row) => row.messageId)).toEqual(["m1"]);
  });

  it("does not spend inherited messages; a text reply does", async () => {
    const t = setup();
    stubApi(
      json(202, dispatched({ content: react.content })),
      json(202, dispatched())
    );
    await startTurn(t, collapse("m1"));
    const second = await startTurn(t, collapse("m2"));
    const carried = async () =>
      (await t.run(async (ctx) => await ctx.db.query("carried").collect()))
        .map((row) => row.messageId)
        .sort();

    // It went out, yet m3's turn still inherits m1 and m2.
    await queue(t, { turnId: second, ...react });
    await settle(t);
    await t.mutation(api.pipeline.completeTurn, {
      spaceId: SPACE_ID,
      turnId: second,
    });
    const third = await startTurn(t, collapse("m3"));
    expect(await carried()).toEqual(["m1", "m2"]);

    // A text reply went out, so m4's turn inherits nothing.
    await queue(t, { turnId: third, content: text });
    await settle(t);
    await t.mutation(api.pipeline.completeTurn, {
      spaceId: SPACE_ID,
      turnId: third,
    });
    await startTurn(t, collapse("m4"));
    expect(await carried()).toEqual([]);
  });

  /** How long after it was queued each row's `claim` is scheduled to run. */
  const claimDelays = async (t: ReturnType<typeof setup>) =>
    (
      await t.run(
        async (ctx) =>
          await ctx.db.system.query("_scheduled_functions").collect()
      )
    )
      .filter((job) => job.name.includes("claim"))
      // `_creationTime` carries sub-millisecond precision.
      .map((job) =>
        Math.max(0, Math.round(job.scheduledTime - job._creationTime))
      );

  it("is not delayed by pacingMs", async () => {
    const t = setup();
    stubApi(json(202, dispatched()));
    const turnId = await startTurn(t);
    await queue(t, { turnId, content: text });

    await queue(t, { turnId, ...react, pacingMs: 800 });
    await queue(t, { turnId, content: text, pacingMs: 800 });

    // The first text and this one go at once; the second text waits for the
    // first to settle.
    expect(await claimDelays(t)).toEqual([0, 0]);
  });

  it("does not count as the first reply, so the reply after it is not delayed", async () => {
    const t = setup();
    stubApi(json(202, dispatched()));
    const turnId = await startTurn(t);

    await queue(t, { turnId, ...react, pacingMs: 800 });
    await queue(t, { turnId, content: text, pacingMs: 800 });

    expect(await claimDelays(t)).toEqual([0, 0]);
  });
});

describe("a reply already going out when a follow-up supersedes its turn", () => {
  const followUp = (t: ReturnType<typeof setup>) =>
    receive(t, collapse("pho_msg_00000000000000000000000002"));

  /** Queue a reply and start sending it, without letting the request finish. */
  const startReply = async (
    t: ReturnType<typeof setup>,
    turnId: Id<"turns">
  ) => {
    await queue(t, { turnId, content: text });
    const rowId = await t.run(
      async (ctx) => (await ctx.db.query("outbox").first())?._id
    );
    await t.mutation(internal.outbox.claim, {
      rowId: rowId as NonNullable<typeof rowId>,
    });
  };

  it("answers the turn, so its messages are not carried into the next one", async () => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    const turnId = await startTurn(t, collapse());
    await startReply(t, turnId);
    await t.mutation(api.pipeline.completeTurn, { spaceId: SPACE_ID, turnId });

    await followUp(t);
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    expect((await outbox(t)).map((row) => row.status)).toEqual(["sent"]);
    expect(
      await t.run(async (ctx) => await ctx.db.query("carried").collect())
    ).toEqual([]);
  });

  it("is retried after a failed attempt instead of being cancelled", async () => {
    const t = setup();
    const photonApi = stubApi(
      json(503, { code: "SERVICE_UNAVAILABLE", status: 503 }),
      json(202, dispatched())
    );
    const turnId = await startTurn(t, collapse());
    await startReply(t, turnId);

    await followUp(t);
    await settle(t);

    expect(photonApi.requests).toHaveLength(2);
    expect(await outbox(t)).toMatchObject([{ status: "sent", attempts: 2 }]);
  });
});

describe("a turn's replies", () => {
  const part = (body: string) => ({
    type: "text",
    format: "plain",
    text: body,
  });

  it("go out one at a time, in the order they were queued", async () => {
    const t = setup();
    const photonApi = stubApi(
      json(503, { code: "SERVICE_UNAVAILABLE", status: 503 }),
      json(202, dispatched())
    );
    const turnId = await startTurn(t);
    await queue(t, { turnId, content: part("one") });
    await queue(t, { turnId, content: part("two") });
    await settle(t);

    // "one" is retried before "two" goes out.
    expect(
      photonApi.requests.map(
        (request) =>
          (request.body as { content: { text: string } }).content.text
      )
    ).toEqual(["one", "one", "two"]);
  });

  it("are spaced pacingMs apart", async () => {
    const t = setup();
    stubApi(json(202, dispatched()));
    const turnId = await startTurn(t);
    for (const body of ["one", "two", "three"]) {
      await queue(t, { turnId, content: part(body), pacingMs: 800 });
    }
    await settle(t);

    const sentAt = (await outbox(t)).map((row) => row.sentAt ?? 0);
    expect((sentAt[1] ?? 0) - (sentAt[0] ?? 0)).toBeGreaterThanOrEqual(800);
    expect((sentAt[2] ?? 0) - (sentAt[1] ?? 0)).toBeGreaterThanOrEqual(800);
  });
});

describe("senderId freezing across retries", () => {
  const OTHER_AGENT_ID = "pho_usr_00000000000000000000000002";

  const runDue = async (t: ReturnType<typeof setup>): Promise<void> => {
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();
  };

  const switchSpaceSender = (
    t: ReturnType<typeof setup>,
    messageId = "pho_msg_00000000000000000000000002"
  ) =>
    receive(t, {
      messageId,
      message: receivedMessage({ id: messageId }),
      senderId: OTHER_AGENT_ID,
    });

  it.each([
    ["sendMessage", { kind: "sendMessage" as const, content: text }],
    ["setSpaceTyping", { kind: "setSpaceTyping" as const }],
  ])(
    "reuses the first attempt's senderId when %s retries after spaces.senderId changes",
    async (_, send) => {
      const t = setup();
      const photonApi = stubApi(
        json(409, { code: "IDEMPOTENCY_REQUEST_IN_PROGRESS", status: 409 }),
        json(202, dispatched())
      );
      const turnId = await startTurn(t);
      await queue(t, { turnId, ...send });

      await runDue(t); // claim #1 freezes AGENT_ID
      await runDue(t); // execute #1 -> 409 retryable -> schedules retry claim
      await switchSpaceSender(t);
      await settle(t); // retry claim #2 + execute #2

      expect(photonApi.requests).toHaveLength(2);
      const [first, second] = photonApi.requests;
      expect(second?.headers["idempotency-key"]).toBe(
        first?.headers["idempotency-key"]
      );
      expect((first?.body as { senderId?: string } | undefined)?.senderId).toBe(
        AGENT_ID
      );
      expect(
        (second?.body as { senderId?: string } | undefined)?.senderId
      ).toBe(AGENT_ID);
      const [row] = await outbox(t);
      expect(row).toMatchObject({ status: "sent", attempts: 2 });
      expect(row).not.toHaveProperty("senderId");
    }
  );

  it("keeps markMessageRead's actorId frozen across retries after spaces.senderId changes", async () => {
    const t = setup();
    const photonApi = stubApi(
      json(503, { code: "SERVICE_UNAVAILABLE", status: 503 }),
      () => new Response(null, { status: 202 })
    );
    const turnId = await startTurn(t);
    await queue(t, { turnId, kind: "markMessageRead" });

    await runDue(t); // claim #1 freezes AGENT_ID
    await runDue(t); // execute #1 -> 503
    await switchSpaceSender(t);
    await settle(t);

    expect(photonApi.requests).toHaveLength(2);
    expect(photonApi.requests[0]?.url).toBe(
      `${BASE_URL}/v1/projects/${PROJECT_ID}/spaces/${SPACE_ID}/read?actorId=${AGENT_ID}`
    );
    expect(photonApi.requests[1]?.url).toBe(photonApi.requests[0]?.url);
    expect((await outbox(t))[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("keeps markMessageRead without actorId across retries if a sender arrives later", async () => {
    const t = setup();
    const photonApi = stubApi(
      json(503, { code: "SERVICE_UNAVAILABLE", status: 503 }),
      () => new Response(null, { status: 202 })
    );
    await queue(t, { kind: "markMessageRead" });

    await runDue(t); // claim #1 sees no senderId
    await runDue(t); // execute #1 -> 503
    await switchSpaceSender(t);
    await settle(t);

    expect(photonApi.requests).toHaveLength(2);
    expect(photonApi.requests[0]?.url).toBe(
      `${BASE_URL}/v1/projects/${PROJECT_ID}/spaces/${SPACE_ID}/read`
    );
    expect(photonApi.requests[1]?.url).toBe(photonApi.requests[0]?.url);
    expect((await outbox(t))[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("reuses the frozen senderId on recover after spaces.senderId changes", async () => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    await queue(t, { turnId: await startTurn(t), content: text });
    const extra = await t.run(
      async (ctx) => await ctx.db.insert("config", credentials)
    );

    await runDue(t); // claim #1 freezes AGENT_ID
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await runDue(t); // execute #1 fails in loadJob before settling
    logged.mockRestore();

    await switchSpaceSender(t);
    await t.run(async (ctx) => await ctx.db.delete("config", extra));
    await settle(t);

    expect(photonApi.requests).toHaveLength(1);
    expect(
      (photonApi.requests[0]?.body as { senderId?: string } | undefined)
        ?.senderId
    ).toBe(AGENT_ID);
    expect((await outbox(t))[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("lets a waiting second reply pick up the updated senderId when claimed", async () => {
    const t = setup();
    const photonApi = stubApi(
      json(503, { code: "SERVICE_UNAVAILABLE", status: 503 }),
      json(202, dispatched()),
      json(202, dispatched())
    );
    const turnId = await startTurn(t);
    await queue(t, {
      turnId,
      content: { type: "text", format: "plain", text: "one" },
    });
    await queue(t, {
      turnId,
      content: { type: "text", format: "plain", text: "two" },
      pacingMs: 800,
    });

    await runDue(t); // claim #1 on "one" freezes AGENT_ID
    await runDue(t); // execute #1 on "one" -> 503
    await switchSpaceSender(t);
    await settle(t);

    expect(
      photonApi.requests.map((request) => ({
        text: (request.body as { content: { text: string } }).content.text,
        senderId: (request.body as { senderId?: string }).senderId,
      }))
    ).toEqual([
      { text: "one", senderId: AGENT_ID },
      { text: "one", senderId: AGENT_ID },
      { text: "two", senderId: OTHER_AGENT_ID },
    ]);
  });

  it("fails sendMessage on claim without a request when the space has no senderId and advances the next reply", async () => {
    const t = setup();
    const photonApi = stubApi(json(202, dispatched()));
    const turnId = await startTurn(t, { senderId: undefined });
    await queue(t, {
      turnId,
      content: { type: "text", format: "plain", text: "one" },
    });
    await queue(t, {
      turnId,
      content: { type: "text", format: "plain", text: "two" },
    });
    await settle(t);

    expect(photonApi.requests).toHaveLength(0);
    expect(await outbox(t)).toMatchObject([
      {
        status: "failed",
        attempts: 1,
        lastError: "no senderId for this space: no event with receivedBy yet",
      },
      {
        status: "failed",
        attempts: 1,
        lastError: "no senderId for this space: no event with receivedBy yet",
      },
    ]);
  });

  it("falls back to spaces.senderId in loadJob for an in-flight row claimed before this release", async () => {
    const t = setup();
    await startTurn(t);
    await queue(t, { content: text });
    const rowId = await t.run(async (ctx) => {
      const row = await ctx.db.query("outbox").first();
      if (!row) {
        throw new Error("expected outbox row");
      }
      await ctx.db.patch("outbox", row._id, {
        status: "sending",
        attempts: 1,
      });
      return row._id;
    });

    const job = await t.query(internal.outbox.loadJob, { rowId });
    expect(job?.senderId).toBe(AGENT_ID);
  });
});
