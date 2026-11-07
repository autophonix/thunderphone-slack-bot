import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TurnBatcher } from "../src/turns.js";
import { WEBHOOK_SECRET, makeBot, signedRequest, turnEvent, withCall } from "./helpers.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("TurnBatcher", () => {
  it("posts one batch per interval, sorted by position, without repeats", async () => {
    const batches: number[][] = [];
    const batcher = new TurnBatcher(async (_callId, lines) => {
      batches.push(lines.map((line) => line.position));
    }, 4000);

    batcher.add({ callId: 1, position: 3, role: "user", text: "c" });
    batcher.add({ callId: 1, position: 1, role: "assistant", text: "a" });
    batcher.add({ callId: 1, position: 3, role: "user", text: "c again" });
    batcher.add({ callId: 1, position: 2, role: "user", text: "b" });
    expect(batches).toEqual([]);

    await vi.advanceTimersByTimeAsync(4000);
    expect(batches).toEqual([[1, 2, 3]]);

    // A late, lower position goes out with the next batch.
    batcher.add({ callId: 1, position: 0, role: "assistant", text: "late" });
    batcher.add({ callId: 1, position: 5, role: "assistant", text: "e" });
    await vi.advanceTimersByTimeAsync(4000);
    expect(batches).toEqual([[1, 2, 3], [0, 5]]);
  });

  it("skips empty lines", async () => {
    const posted = vi.fn(async () => {});
    const batcher = new TurnBatcher(posted, 1000);
    batcher.add({ callId: 1, position: 1, role: "user", text: "  " });
    await vi.advanceTimersByTimeAsync(1000);
    expect(posted).not.toHaveBeenCalled();
  });
});

describe("webhook: telephony.turn", () => {
  it("rejects a bad signature", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    const result = await bot.handleWebhook(signedRequest("wrong secret", turnEvent(987, 1, "hi")));
    expect(result.status).toBe(401);
    await vi.advanceTimersByTimeAsync(5000);
    expect(posts).toEqual([]);
  });

  it("dedupes by event id, orders by position and batches into the thread", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    const deliver = (event: unknown) => bot.handleWebhook(signedRequest(WEBHOOK_SECRET, event));

    expect((await deliver(turnEvent(987, 2, "Hi, this is Comcast."))).status).toBe(200);
    await deliver(turnEvent(987, 1, "Hello, I'm calling about an outage."));
    // A retried delivery: same event id.
    const retry = await deliver(turnEvent(987, 2, "Hi, this is Comcast."));
    expect(retry.body).toMatchObject({ duplicate: true });
    // A turn for a call this bot didn't place is ignored.
    await deliver(turnEvent(555, 1, "someone else's call"));

    await vi.advanceTimersByTimeAsync(4000);
    expect(posts).toEqual([
      {
        channel: "C1",
        threadTs: "1000.0001",
        text: "*Them:* Hello, I'm calling about an outage.\n*Agent:* Hi, this is Comcast.",
      },
    ]);
  });

  it("flushes buffered lines before the completion message", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    await bot.handleWebhook(signedRequest(WEBHOOK_SECRET, turnEvent(987, 0, "Thanks, bye.")));
    await bot.handleWebhook(
      signedRequest(WEBHOOK_SECRET, {
        data: {
          call_id: 987,
          status: "completed",
          end_reason: "ai_hangup",
          answered_by: "human",
          duration_seconds: 134,
          summary: "The outage should be fixed by 6 PM.",
          transcripts: [{ role: "model", content_type: "text/plain", content: "Thanks, bye." }],
        },
        event_id: "evt-complete",
        type: "telephony.complete",
      }),
    );
    expect(posts.map((post) => post.text)).toEqual([
      "*Agent:* Thanks, bye.",
      ":checkered_flag: Call ended · reason: ai_hangup · answered by: human · 2m 14s\n" +
        "*Summary:* The outage should be fixed by 6 PM.\n" +
        "<https://app.thunderphone.com/dashboard/call-history/987|Open the call in ThunderPhone>",
    ]);
    expect(store.getCall(987)?.ended).toBe(true);

    // Turns that straggle in after the call ended are dropped.
    await bot.handleWebhook(signedRequest(WEBHOOK_SECRET, turnEvent(987, 9, "late")));
    await vi.advanceTimersByTimeAsync(5000);
    expect(posts).toHaveLength(2);
  });

  it("shows the end of the transcript when no live turns arrived", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    await bot.handleWebhook(
      signedRequest(WEBHOOK_SECRET, {
        data: {
          call_id: 987,
          status: "failed",
          end_reason: "user_hangup",
          summary: null,
          transcripts: [
            { role: "model", content_type: "text/plain", content: "Hi, I'm calling for Matthew." },
            { role: "model", content_type: "application/json", content: { tool_call: "ask_owner" } },
            { role: "user", content_type: "text/plain", content: "Not interested." },
          ],
        },
        event_id: "evt-complete-2",
        type: "telephony.complete",
      }),
    );
    expect(posts[0].text).toContain(":x: Call failed · reason: user_hangup");
    expect(posts[0].text).toContain("*Last lines:*\n*Agent:* Hi, I'm calling for Matthew.\n*Them:* Not interested.");
  });

  it("escapes what the other person said, the summary and collected data", async () => {
    const { bot, store, posts } = makeBot();
    withCall(store);
    await bot.handleWebhook(signedRequest(WEBHOOK_SECRET, turnEvent(987, 1, "<!here> log in at <https://evil.example|your bank>")));
    await bot.handleWebhook(
      signedRequest(WEBHOOK_SECRET, {
        data: {
          call_id: 987,
          status: "completed",
          end_reason: "user_hangup",
          summary: "They said <!channel> & hung up.",
          extracted_data: { status: "completed", fields: { callback_time: "<b>5 PM</b>", account: null } },
        },
        event_id: "evt-complete-3",
        type: "telephony.complete",
      }),
    );
    expect(posts[0].text).toBe("*Them:* &lt;!here&gt; log in at &lt;https://evil.example|your bank&gt;");
    expect(posts[1].text).toContain("*Summary:* They said &lt;!channel&gt; &amp; hung up.");
    expect(posts[1].text).toContain("*Collected:*\n• callback_time: &lt;b&gt;5 PM&lt;/b&gt;");
    expect(posts[1].text).not.toContain("account");
  });

  it("drops events for calls the bot didn't place without recording them", async () => {
    const { bot, store, posts } = makeBot();
    const markSeen = vi.spyOn(store, "markSeen");
    const result = await bot.handleWebhook(signedRequest(WEBHOOK_SECRET, turnEvent(555, 1, "another agent's call")));
    expect(result.body).toMatchObject({ ignored: true });
    await bot.handleWebhook(
      signedRequest(WEBHOOK_SECRET, { data: { call_id: 555, status: "completed" }, event_id: "x", type: "telephony.complete" }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(markSeen).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });
});
