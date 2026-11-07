import { describe, expect, it, vi } from "vitest";
import type { SlackMessage } from "../src/bot.js";
import { ThunderPhoneClient } from "../src/thunderphone.js";
import { OWNER, makeBot, withCall } from "./helpers.js";

const dm = (text: string, extra: Partial<SlackMessage> = {}): SlackMessage => ({
  source: "message",
  channelType: "im",
  user: OWNER,
  text,
  channel: "D1",
  ts: "1731000000.000100",
  threadTs: undefined,
  ...extra,
});

const threadReply = (text: string, extra: Partial<SlackMessage> = {}): SlackMessage => ({
  source: "message",
  channelType: "channel",
  user: OWNER,
  text,
  channel: "C1",
  ts: "1000.0005",
  threadTs: "1000.0001",
  ...extra,
});

describe("starting a call", () => {
  it("places the call with the task as context and replies in a thread", async () => {
    const { bot, store, api, posts } = makeBot();
    await bot.onSlackMessage(dm("call comcast get the outage ETA for account 4471"));

    expect(api.startCall).toHaveBeenCalledWith({
      fromNumber: "+15551234567",
      toNumber: "+18005550100",
      agentId: 12,
      context: "Matthew asked: get the outage ETA for account 4471",
      idempotencyKey: "slack-D1-1731000000.000100",
    });
    expect(store.getCallByThread("D1", "1731000000.000100")?.callId).toBe(987);
    expect(posts).toEqual([
      expect.objectContaining({ channel: "D1", threadTs: "1731000000.000100", text: expect.stringContaining("Calling comcast (+18005550100)") }),
    ]);
  });

  it("ignores a repeated Slack event and the message copy of an @mention", async () => {
    const { bot, api } = makeBot();
    const mention = dm("<@U0BOT> call comcast check the ETA", { source: "mention", channelType: undefined, channel: "C1" });
    await bot.onSlackMessage(mention);
    await bot.onSlackMessage(mention);
    await bot.onSlackMessage({ ...mention, source: "message", channelType: "channel" });
    expect(api.startCall).toHaveBeenCalledTimes(1);
  });

  it("refuses users who aren't allowed", async () => {
    const { bot, api, posts } = makeBot();
    await bot.onSlackMessage(dm("call comcast check the ETA", { user: "U_STRANGER" }));
    expect(api.startCall).not.toHaveBeenCalled();
    expect(posts[0].text).toContain("not set up to place calls");
  });

  it("reports an API error in the thread", async () => {
    const { bot, api, store, posts } = makeBot();
    api.startCall.mockResolvedValueOnce({ ok: false, status: 402, message: "402 Insufficient balance" });
    await bot.onSlackMessage(dm("call comcast check the ETA"));
    expect(posts[0].text).toBe("Couldn't start the call: 402 Insufficient balance");
    expect(store.getCallByThread("D1", "1731000000.000100")).toBeUndefined();
  });
  it("doesn't whisper the @mention that started a call inside an existing thread", async () => {
    const { bot, store, api } = makeBot();
    // An @mention replying in someone's thread (root 1000.0001) asks for a call.
    const mention = threadReply("<@U0BOT> call comcast ask for the ETA", { source: "mention", channelType: undefined });
    await bot.onSlackMessage(mention);
    expect(store.getCallByThread("C1", "1000.0001")).toMatchObject({ callId: 987, startTs: "1000.0005" });
    // Its message-event copy arrives after the call was saved.
    await bot.onSlackMessage({ ...mention, source: "message", channelType: "channel" });
    expect(api.whisper).not.toHaveBeenCalled();
  });

  it("records only the Slack messages it acts on", async () => {
    const { bot, store } = makeBot();
    const markSeen = vi.spyOn(store, "markSeen");
    // A channel message that isn't an @mention or a call-thread reply.
    await bot.onSlackMessage(threadReply("lunch?", { threadTs: undefined }));
    await bot.onSlackMessage(threadReply("unrelated thread chatter"));
    expect(markSeen).not.toHaveBeenCalled();
  });

  it("reports a network failure and a replay of a failed call", async () => {
    const { bot, api, store, posts } = makeBot();
    api.startCall.mockResolvedValueOnce({ ok: false, status: 0, message: "network error: fetch failed" });
    await bot.onSlackMessage(dm("call comcast check the ETA"));
    expect(posts[0].text).toBe("Couldn't start the call: network error: fetch failed");
    expect(store.getCallByThread("D1", "1731000000.000100")).toBeUndefined();
  });
});

describe("replies in a call's thread", () => {
  it("whispers to the agent when no question is pending", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.onSlackMessage(threadReply("<@U0BOT> Ask whether they can waive the late fee."));
    expect(api.whisper).toHaveBeenCalledWith(987, "Ask whether they can waive the late fee.");
    expect(posts[0].text).toContain("Whispered to the agent");
  });

  it("decodes Slack's escapes before whispering, and escapes API errors when posting", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.onSlackMessage(threadReply("Offer &lt;= $20 &amp; ask about <https://example.com/fees|fees>"));
    expect(api.whisper).toHaveBeenCalledWith(987, "Offer <= $20 & ask about fees (https://example.com/fees)");

    api.whisper.mockResolvedValueOnce({ error: "502 <!here>" });
    await bot.onSlackMessage(threadReply("again", { ts: "1000.0009" }));
    expect(posts.at(-1)?.text).toBe("Couldn't reach the agent: 502 &lt;!here&gt;");
  });

  it("tells the thread when the call has ended (409)", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    api.whisper.mockResolvedValueOnce("ended");
    await bot.onSlackMessage(threadReply("one more thing"));
    expect(posts[0].text).toContain("call has ended");
    expect(store.getCall(987)?.ended).toBe(true);

    await bot.onSlackMessage(threadReply("and another", { ts: "1000.0006" }));
    expect(api.whisper).toHaveBeenCalledTimes(1);
  });

  it("refuses a whisper over 1000 characters", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.onSlackMessage(threadReply("x".repeat(1001)));
    expect(api.whisper).not.toHaveBeenCalled();
    expect(posts[0].text).toContain("at most 1000");
  });

  it("ignores replies from people who aren't allowed, and the mention copy", async () => {
    const { bot, store, api } = makeBot();
    withCall(store);
    await bot.onSlackMessage(threadReply("hi", { user: "U_STRANGER" }));
    await bot.onSlackMessage(threadReply("hi", { source: "mention", ts: "1000.0007" }));
    expect(api.whisper).not.toHaveBeenCalled();
  });
});

describe("ThunderPhoneClient", () => {
  const respond = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

  it("sends POST /v1/call with the documented fields", async () => {
    const fetchMock = respond(201, { call_id: 987654321, status: "initiated" });
    const client = new ThunderPhoneClient("sk_test", "https://api.example.test", fetchMock);
    const result = await client.startCall({
      fromNumber: "+15551234567",
      toNumber: "+18005550100",
      agentId: 12,
      context: "get the ETA",
      idempotencyKey: "slack-C1-1",
    });
    expect(result).toEqual({ ok: true, callId: 987654321, replay: false });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.test/v1/call");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk_test");
    expect(JSON.parse(init.body as string)).toEqual({
      from_number: "+15551234567",
      to_number: "+18005550100",
      agent_id: 12,
      context: "get the ETA",
      idempotency_key: "slack-C1-1",
    });
  });

  it("reports an idempotent replay and errors", async () => {
    const replay = new ThunderPhoneClient("k", "https://x", respond(200, { call_id: 5, idempotent_replay: true }));
    expect(await replay.startCall({ fromNumber: "a", toNumber: "b", context: "c", idempotencyKey: "d" })).toEqual({
      ok: true,
      callId: 5,
      replay: true,
    });
    const limited = new ThunderPhoneClient("k", "https://x", respond(429, { code: "concurrent_call_limit_reached", detail: "Too many calls" }));
    expect(await limited.startCall({ fromNumber: "a", toNumber: "b", context: "c", idempotencyKey: "d" })).toEqual({
      ok: false,
      status: 429,
      message: "429 concurrent_call_limit_reached: Too many calls",
    });
  });

  it("turns a replayed failed call and network errors into failures", async () => {
    const failed = new ThunderPhoneClient(
      "k",
      "https://x",
      respond(200, { call_id: 5, status: "failed", idempotent_replay: true, failure_reason: "number_failed" }),
    );
    expect(await failed.startCall({ fromNumber: "a", toNumber: "b", context: "c", idempotencyKey: "d" })).toEqual({
      ok: false,
      status: 200,
      message: "call 5 failed: number_failed",
    });
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const client = new ThunderPhoneClient("k", "https://x", offline);
    expect(await client.startCall({ fromNumber: "a", toNumber: "b", context: "c", idempotencyKey: "d" })).toMatchObject({
      ok: false,
      status: 0,
      message: "network error: fetch failed",
    });
    expect(await client.whisper(1, "hi")).toEqual({ error: "network error: fetch failed" });
  });

  it("maps whisper responses", async () => {
    expect(await new ThunderPhoneClient("k", "https://x", respond(202, { status: "sent" })).whisper(1, "hi")).toBe("sent");
    expect(await new ThunderPhoneClient("k", "https://x", respond(409, { detail: "not live" })).whisper(1, "hi")).toBe("ended");
    expect(await new ThunderPhoneClient("k", "https://x", respond(502, { detail: "delivery failed" })).whisper(1, "hi")).toEqual({
      error: "502 delivery failed",
    });
  });

  it("sends POST /v1/calls/{id}/tool-results and maps its responses", async () => {
    const fetchMock = respond(202, { status: "accepted" });
    const client = new ThunderPhoneClient("sk_test", "https://api.example.test", fetchMock);
    expect(await client.deliverToolResult(987, "q-C1-2000.0001", { answer: "Yes", answered_by: "U1" })).toBe("accepted");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.test/v1/calls/987/tool-results");
    expect(JSON.parse(init.body as string)).toEqual({
      request_id: "q-C1-2000.0001",
      result: { answer: "Yes", answered_by: "U1" },
    });

    const deliver = (status: number, body: unknown) =>
      new ThunderPhoneClient("k", "https://x", respond(status, body)).deliverToolResult(1, "q", { answer: "a" });
    expect(await deliver(409, { detail: "no open request" })).toBe("closed");
    expect(await deliver(404, { detail: "Not found." })).toEqual({ error: "404 Not found." });
    expect(await deliver(400, { detail: "request_id is required" })).toEqual({ error: "400 request_id is required" });
    expect(await deliver(502, { detail: "delivery failed" })).toEqual({ error: "502 delivery failed" });
  });
});
