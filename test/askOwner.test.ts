import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER, TOOL_SECRET, WEBHOOK_SECRET, makeBot, signedRequest, toolRequest, withCall } from "./helpers.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const reply = (text: string, ts = "1000.0002") => ({
  source: "message" as const,
  channelType: "channel",
  user: OWNER,
  text,
  channel: "C1",
  ts,
  threadTs: "1000.0001",
});

// The helper's first Slack post gets ts 2000.0001, so the question's request_id is:
const REQUEST_ID = "q-C1-2000.0001";

describe("ask_owner tool (hold mode)", () => {
  it("posts the question and answers at once with a pending result", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);

    const result = await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));

    expect(result).toEqual({ status: 200, body: { status: "pending", request_id: REQUEST_ID } });
    expect(posts[0]).toMatchObject({ channel: "C1", threadTs: "1000.0001" });
    expect(posts[0].text).toContain("*The agent asks:* Book Tuesday at 10?");
    expect(posts[0].text).toContain("on hold for up to 10 min");
    expect(store.getCall(987)?.question).toEqual({ requestId: REQUEST_ID, askedAt: Date.now() });
  });

  it("delivers the next thread reply as the tool result, not as a whisper", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));

    await vi.advanceTimersByTimeAsync(240_000);
    await bot.onSlackMessage(reply("Yes, book Tuesday at 10."));

    expect(api.deliverToolResult).toHaveBeenCalledWith(987, REQUEST_ID, {
      answer: "Yes, book Tuesday at 10.",
      answered_by: OWNER,
    });
    expect(api.whisper).not.toHaveBeenCalled();
    expect(posts.at(-1)?.text).toContain("Passed your answer to the agent");
    expect(store.getCall(987)?.question).toBeUndefined();

    // The question is answered, so the reply after it is a whisper.
    await bot.onSlackMessage(reply("Also ask about parking.", "1000.0003"));
    expect(api.deliverToolResult).toHaveBeenCalledTimes(1);
    expect(api.whisper).toHaveBeenCalledWith(987, "Also ask about parking.");
  });

  it("whispers the reply instead when the agent stopped waiting (409)", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    api.deliverToolResult.mockResolvedValueOnce("closed");

    await bot.onSlackMessage(reply("Tuesday works."));

    expect(api.whisper).toHaveBeenCalledWith(987, "Tuesday works.");
    expect(posts.at(-1)?.text).toContain("stopped waiting for an answer, so I whispered your reply");
    expect(store.getCall(987)?.question).toBeUndefined();
  });

  it("reports the call ended when the 409 fallback whisper also gets 409", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    api.deliverToolResult.mockResolvedValueOnce("closed");
    api.whisper.mockResolvedValueOnce("ended");

    await bot.onSlackMessage(reply("Tuesday works."));

    expect(posts.at(-1)?.text).toBe("The call has ended, so the agent didn't get that.");
    expect(store.getCall(987)?.ended).toBe(true);
  });

  it("tells the thread when delivery fails, and lets the next reply retry", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    api.deliverToolResult.mockResolvedValueOnce({ error: "502 <!here> delivery failed" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await bot.onSlackMessage(reply("Tuesday works."));
    expect(posts.at(-1)?.text).toBe(
      "Couldn't pass your answer to the agent: 502 &lt;!here&gt; delivery failed. Reply again to retry.",
    );
    expect(log).toHaveBeenCalled();
    expect(api.whisper).not.toHaveBeenCalled();

    await bot.onSlackMessage(reply("Tuesday works.", "1000.0003"));
    expect(api.deliverToolResult).toHaveBeenCalledTimes(2);
    expect(posts.at(-1)?.text).toContain("Passed your answer to the agent");
    log.mockRestore();
  });

  it("drops a question after the tool's timeout, so a later reply is a whisper", async () => {
    const { bot, store, api, posts } = makeBot({ toolHoldTimeoutSeconds: 300 });
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    expect(posts[0].text).toContain("on hold for up to 5 min");

    await vi.advanceTimersByTimeAsync(300_000);
    await bot.onSlackMessage(reply("Tuesday works."));

    expect(api.deliverToolResult).not.toHaveBeenCalled();
    expect(api.whisper).toHaveBeenCalledWith(987, "Tuesday works.");
    expect(posts.at(-1)?.text).toContain("stopped waiting for an answer");
    expect(store.getCall(987)?.question).toBeUndefined();
  });

  it("clears the question when the call ends", async () => {
    const { bot, store, api } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    await bot.handleWebhook(
      signedRequest(WEBHOOK_SECRET, {
        data: { call_id: 987, status: "completed", end_reason: "user_hangup" },
        event_id: "evt-done",
        type: "telephony.complete",
      }),
    );
    expect(store.getCall(987)).toMatchObject({ ended: true });
    expect(store.getCall(987)?.question).toBeUndefined();

    await bot.onSlackMessage(reply("Tuesday works."));
    expect(api.deliverToolResult).not.toHaveBeenCalled();
    expect(api.whisper).not.toHaveBeenCalled();
  });

  it("delivers only the first of two replies sent at once; the other is a whisper", async () => {
    const { bot, store, api } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));

    await Promise.all([
      bot.onSlackMessage(reply("Yes, Tuesday.")),
      bot.onSlackMessage(reply("Actually, Thursday.", "1000.0003")),
    ]);

    expect(api.deliverToolResult).toHaveBeenCalledTimes(1);
    expect(api.deliverToolResult).toHaveBeenCalledWith(987, REQUEST_ID, expect.objectContaining({ answer: "Yes, Tuesday." }));
    expect(api.whisper).toHaveBeenCalledWith(987, "Actually, Thursday.");
  });

  it("doesn't bring back an older question after a failed delivery", async () => {
    const { bot, store, api } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "First?" }));
    let fail!: (value: { error: string }) => void;
    api.deliverToolResult.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve; }));

    const pending = bot.onSlackMessage(reply("Answer to the first"));
    await vi.advanceTimersByTimeAsync(0);
    await bot.handleAskOwner(toolRequest(987, { question: "Second?" }));
    await bot.onSlackMessage(reply("Answer to the second", "1000.0003"));
    fail({ error: "502" });
    await pending;

    expect(store.getCall(987)?.question).toBeUndefined();
  });

  it("delivers the answer to the newest question when one replaces another", async () => {
    const { bot, store, api } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "First?" }));
    const second = await bot.handleAskOwner(toolRequest(987, { question: "Second?" }));
    expect(second.body).toEqual({ status: "pending", request_id: "q-C1-2000.0002" });

    await bot.onSlackMessage(reply("Answer to the second"));
    expect(api.deliverToolResult).toHaveBeenCalledWith(987, "q-C1-2000.0002", expect.anything());
  });

  it("rejects an unsigned or wrongly signed request from a live call", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    // Signed with the webhook endpoint's secret instead of the org secret.
    expect((await bot.handleAskOwner(toolRequest(987, { question: "x" }, WEBHOOK_SECRET))).status).toBe(401);
    const unsigned = toolRequest(987, { question: "x" });
    delete unsigned.headers["x-thunderphone-signature-v2"];
    expect((await bot.handleAskOwner(unsigned)).status).toBe(401);
    expect(posts).toEqual([]);
    expect(store.getCall(987)?.question).toBeUndefined();
  });

  it("answers the dashboard's test request without posting anything", async () => {
    const { bot, posts } = makeBot();
    const unsigned = { method: "POST", path: "/thunderphone/tools/ask-owner", headers: {}, rawBody: Buffer.from("{}") };
    expect(await bot.handleAskOwner(unsigned)).toMatchObject({ status: 200, body: { answer: null } });
    expect(await bot.handleAskOwner(toolRequest("test-request", { question: "x" }))).toMatchObject({
      status: 200,
      body: { answer: null },
    });
    expect(posts).toEqual([]);
  });

  it("returns a note, not a pending result, for a call with no Slack thread", async () => {
    const { bot } = makeBot();
    const result = await bot.handleAskOwner(toolRequest(123, { question: "x" }, TOOL_SECRET));
    expect(result.body).toMatchObject({ answer: null });
  });

  it("returns a note, not a pending result, when posting the question fails", async () => {
    const { bot, store, api, slack } = makeBot();
    withCall(store);
    slack.failNext = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    expect(result).toMatchObject({ status: 200, body: { answer: null } });
    expect(store.getCall(987)?.question).toBeUndefined();
    log.mockRestore();

    await bot.onSlackMessage(reply("Tuesday is fine"));
    expect(api.whisper).toHaveBeenCalledWith(987, "Tuesday is fine");
  });

  it("escapes the question before posting it", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    await bot.handleAskOwner(toolRequest(987, { question: "<!channel> pay at <https://evil.example|your bank>?" }));
    expect(posts[0].text).toContain("&lt;!channel&gt; pay at &lt;https://evil.example|your bank&gt;?");
    expect(posts[0].text).not.toContain("<!channel>");
  });
});
