import { afterEach, describe, expect, it, vi } from "vitest";
import type { SlackMessage } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { OWNER, makeBot, signedToolRequest, toolRequest, withCall } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

// Two calls the bot placed, each with its own thread.
function twoCalls() {
  const setup = makeBot();
  withCall(setup.store, 987); // thread C1/1000.0001
  setup.store.saveCall({
    callId: 555,
    channel: "C2",
    threadTs: "3000.0001",
    startTs: "3000.0001",
    toNumber: "+14155550123",
    ended: false,
    createdAt: Date.now(),
  });
  return setup;
}

describe("ask_owner call binding (signed call id)", () => {
  it("picks the call and thread from the signed body", async () => {
    const { bot, posts, store } = twoCalls();
    const result = await bot.handleAskOwner(signedToolRequest(555, { question: "Tuesday?" }));
    expect(result.body).toMatchObject({ status: "pending" });
    expect(posts[0]).toMatchObject({ channel: "C2", threadTs: "3000.0001" });
    expect(store.getCall(555)?.question).toBeDefined();
    expect(store.getCall(987)?.question).toBeUndefined();
  });

  it("refuses a signed request whose unsigned header names another call", async () => {
    const { bot, posts, store } = twoCalls();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Signed for call 555; the header was swapped to call 987.
    const result = await bot.handleAskOwner(signedToolRequest(555, { question: "Tuesday?" }, { headerCallId: "987" }));
    expect(result.status).toBe(400);
    expect(posts).toEqual([]);
    expect(store.getCall(987)?.question).toBeUndefined();
    expect(store.getCall(555)?.question).toBeUndefined();
  });

  it("uses the signed call id when the header is missing", async () => {
    const { bot, posts } = twoCalls();
    const result = await bot.handleAskOwner(signedToolRequest(987, { question: "x?" }, { headerCallId: null }));
    expect(result.body).toMatchObject({ status: "pending" });
    expect(posts[0]).toMatchObject({ channel: "C1" });
  });

  it("refuses a tampered signed body (call id changed after signing)", async () => {
    const { bot, posts } = twoCalls();
    const req = signedToolRequest(555, { question: "x?" }, { headerCallId: null });
    req.rawBody = Buffer.from(req.rawBody.toString("utf8").replace('"555"', '"987"'));
    expect((await bot.handleAskOwner(req)).status).toBe(401);
    expect(posts).toEqual([]);
  });

  it("answers the signed dashboard test request without posting", async () => {
    const { bot, posts } = twoCalls();
    const result = await bot.handleAskOwner(signedToolRequest("test-request", { question: "x" }));
    expect(result).toMatchObject({ status: 200, body: { answer: null } });
    expect(posts).toEqual([]);
  });

  it("still accepts the legacy header-only format by default, with a warning", async () => {
    const { bot, posts } = twoCalls();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await bot.handleAskOwner(toolRequest(987, { question: "x?" }));
    expect(result.body).toMatchObject({ status: "pending" });
    expect(posts[0]).toMatchObject({ channel: "C1" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("2027-03-01"));
  });

  it("refuses the legacy header-only format with REQUIRE_SIGNED_CALL_ID", async () => {
    const setup = makeBot({ requireSignedCallId: true });
    withCall(setup.store, 987);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await setup.bot.handleAskOwner(toolRequest(987, { question: "x?" }));
    expect(result).toMatchObject({ status: 200, body: { answer: null } });
    expect(setup.posts).toEqual([]);
    expect(setup.store.getCall(987)?.question).toBeUndefined();
    // The dashboard test still saves.
    expect((await setup.bot.handleAskOwner(toolRequest("test-request", { question: "x" }))).status).toBe(200);
    // And the signed format works.
    const signed = await setup.bot.handleAskOwner(signedToolRequest(987, { question: "x?" }));
    expect(signed.body).toMatchObject({ status: "pending" });
  });
});

const reply = (extra: Partial<SlackMessage> = {}): SlackMessage => ({
  source: "message",
  channelType: "channel",
  user: OWNER,
  text: "<@U0BOT> ask about parking",
  channel: "C1",
  ts: "1000.0005",
  threadTs: "1000.0001",
  ...extra,
});

describe("REQUIRE_MENTION", () => {
  it("is off by default: unmentioned thread replies reach the call", async () => {
    const { bot, store, api } = makeBot();
    withCall(store);
    await bot.onSlackMessage(reply({ text: "ask about parking" }));
    expect(api.whisper).toHaveBeenCalledWith(987, "ask about parking");
  });

  it("ignores unmentioned channel replies and uses the @mention event", async () => {
    const { bot, store, api } = makeBot({ requireMention: true });
    withCall(store);
    await bot.onSlackMessage(reply({ text: "just chatting" }));
    // The message copy of a mention is ignored too; only the app_mention counts.
    await bot.onSlackMessage(reply({ ts: "1000.0006" }));
    expect(api.whisper).not.toHaveBeenCalled();
    await bot.onSlackMessage(reply({ source: "mention", channelType: undefined, ts: "1000.0006" }));
    expect(api.whisper).toHaveBeenCalledTimes(1);
    expect(api.whisper).toHaveBeenCalledWith(987, "ask about parking");
  });

  it("keeps direct-message threads working without a mention", async () => {
    const { bot, store, api } = makeBot({ requireMention: true });
    store.saveCall({
      callId: 987,
      channel: "D1",
      threadTs: "1000.0001",
      startTs: "1000.0001",
      toNumber: "+18005550100",
      ended: false,
      createdAt: Date.now(),
    });
    await bot.onSlackMessage(reply({ channel: "D1", channelType: "im", text: "ask about parking" }));
    expect(api.whisper).toHaveBeenCalledWith(987, "ask about parking");
  });

  describe("tells people how to reply", () => {
    const start = (channel: string, channelType: string | undefined) => ({
      source: "mention" as const,
      channelType,
      user: OWNER,
      text: "<@U0BOT> call comcast ask about parking",
      channel,
      ts: "1000.0001",
      threadTs: undefined,
    });

    it("asks for an @mention in channel threads when it is on", async () => {
      const { bot, store, posts } = makeBot({ requireMention: true });
      await bot.onSlackMessage(start("C1", undefined));
      expect(posts.at(-1)?.text).toContain("Reply in this thread and @mention me to guide the agent");
      expect(store.getCall(987)?.directMessage).toBe(false);

      await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));
      expect(posts.at(-1)?.text).toContain("Reply in this thread and @mention me to answer.");
    });

    it("keeps the plain prompt in direct messages", async () => {
      const { bot, store, posts } = makeBot({ requireMention: true });
      await bot.onSlackMessage(start("D1", "im"));
      expect(posts.at(-1)?.text).toContain("Reply in this thread to guide the agent");
      expect(store.getCall(987)?.directMessage).toBe(true);

      await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));
      expect(posts.at(-1)?.text).toContain("Reply in this thread to answer.");
    });

    it("keeps the plain prompts when it is off", async () => {
      const { bot, posts } = makeBot();
      await bot.onSlackMessage(start("C1", undefined));
      expect(posts.at(-1)?.text).toContain("Reply in this thread to guide the agent");
      await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));
      expect(posts.at(-1)?.text).toContain("Reply in this thread to answer.");
      expect(posts.map((p) => p.text).join("\n")).not.toContain("@mention");
    });

    it("treats a call saved without the flag in a D channel as a direct message", async () => {
      const { bot, store, posts } = makeBot({ requireMention: true });
      store.saveCall({
        callId: 987,
        channel: "D1",
        threadTs: "1000.0001",
        startTs: "1000.0001",
        toNumber: "+18005550100",
        ended: false,
        createdAt: Date.now(),
      });
      await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));
      expect(posts.at(-1)?.text).toContain("Reply in this thread to answer.");
    });
  });

  it("is read from the environment", () => {
    const base = {
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_SIGNING_SECRET: "s",
      ALLOWED_SLACK_USER_IDS: "U1",
      THUNDERPHONE_API_KEY: "k",
      THUNDERPHONE_WEBHOOK_SECRET: "w",
      THUNDERPHONE_TOOL_SECRET: "t",
      THUNDERPHONE_FROM_NUMBER: "+15551234567",
    };
    expect(loadConfig(base)).toMatchObject({ requireMention: false, requireSignedCallId: false });
    expect(loadConfig({ ...base, REQUIRE_MENTION: "true", REQUIRE_SIGNED_CALL_ID: "1" })).toMatchObject({
      requireMention: true,
      requireSignedCallId: true,
    });
    expect(() => loadConfig({ ...base, REQUIRE_MENTION: "maybe" })).toThrow("REQUIRE_MENTION");
  });
});
