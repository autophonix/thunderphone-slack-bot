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

describe("ask_owner tool", () => {
  it("posts the question, waits, and returns the thread reply as the answer", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);

    const pending = bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday at 10?" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(posts[0].text).toContain("*The agent asks:* Book Tuesday at 10?");

    await vi.advanceTimersByTimeAsync(30_000);
    await bot.onSlackMessage(reply("Yes, book Tuesday at 10."));

    expect(await pending).toEqual({ status: 200, body: { answer: "Yes, book Tuesday at 10." } });
    expect(api.whisper).not.toHaveBeenCalled();
    expect(posts.at(-1)?.text).toContain("Passed your answer to the agent");
  });

  it("returns a null answer with a note when nobody replies in time", async () => {
    const { bot, store, api, posts } = makeBot({ askOwnerWaitSeconds: 170 });
    withCall(store);

    const pending = bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    await vi.advanceTimersByTimeAsync(169_999);
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({
      status: 200,
      body: { answer: null, note: "No reply yet. Offer to take a message." },
    });
    expect(posts.at(-1)?.text).toContain("No answer in time");

    // A late reply becomes a whisper instead.
    await bot.onSlackMessage(reply("Tell them Tuesday works."));
    expect(api.whisper).toHaveBeenCalledWith(987, "Tell them Tuesday works.");
  });

  it("stops waiting when the call ends", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    const pending = bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    await vi.advanceTimersByTimeAsync(0);
    await bot.handleWebhook(
      signedRequest(WEBHOOK_SECRET, {
        data: { call_id: 987, status: "completed", end_reason: "user_hangup" },
        event_id: "evt-done",
        type: "telephony.complete",
      }),
    );
    expect((await pending).body).toMatchObject({ answer: null });
    expect(posts.some((post) => post.text.includes("No answer in time"))).toBe(false);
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

  it("returns a note for a call with no Slack thread", async () => {
    const { bot } = makeBot();
    const result = await bot.handleAskOwner(toolRequest(123, { question: "x" }, TOOL_SECRET));
    expect(result.body).toMatchObject({ answer: null });
  });

  it("escapes the question before posting it", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    void bot.handleAskOwner(toolRequest(987, { question: "<!channel> pay at <https://evil.example|your bank>?" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(posts[0].text).toContain("&lt;!channel&gt; pay at &lt;https://evil.example|your bank&gt;?");
    expect(posts[0].text).not.toContain("<!channel>");
  });

  it("cancels the question when ThunderPhone closes the request", async () => {
    const { bot, store, api, posts } = makeBot();
    withCall(store);
    const closed = new AbortController();
    const pending = bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }), closed.signal);
    await vi.advanceTimersByTimeAsync(0);

    closed.abort();
    expect((await pending).body).toMatchObject({ answer: null });
    expect(bot.questions.has(987)).toBe(false);
    expect(posts.some((post) => post.text.includes("No answer in time"))).toBe(false);

    // The next reply is a whisper, not an answer to a question nobody waits for.
    await bot.onSlackMessage(reply("Tuesday is fine"));
    expect(api.whisper).toHaveBeenCalledWith(987, "Tuesday is fine");
  });

  it("cancels the question when posting it to Slack fails", async () => {
    const { bot, store, api, slack } = makeBot();
    withCall(store);
    slack.failNext = true;
    const result = await bot.handleAskOwner(toolRequest(987, { question: "Book Tuesday?" }));
    expect(result).toMatchObject({ status: 200, body: { answer: null } });
    expect(bot.questions.has(987)).toBe(false);

    await bot.onSlackMessage(reply("Tuesday is fine"));
    expect(api.whisper).toHaveBeenCalledWith(987, "Tuesday is fine");
  });

  it("doesn't post the timeout note for a question a newer one replaced", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    const first = bot.handleAskOwner(toolRequest(987, { question: "First?" }));
    await vi.advanceTimersByTimeAsync(0);
    const second = bot.handleAskOwner(toolRequest(987, { question: "Second?" }));
    await vi.advanceTimersByTimeAsync(0);
    expect((await first).body).toMatchObject({ answer: null });
    expect(posts.some((post) => post.text.includes("No answer in time"))).toBe(false);

    await bot.onSlackMessage(reply("Answer to the second"));
    expect((await second).body).toEqual({ answer: "Answer to the second" });
  });
});
