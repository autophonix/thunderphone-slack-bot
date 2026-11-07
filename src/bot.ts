// The bot's behaviour, kept apart from Slack's and Express's wiring (index.ts)
// so it can be tested without either.
import { PendingQuestions } from "./askOwner.js";
import { parseCallCommand } from "./commands.js";
import type { Config } from "./config.js";
import { type SignedRequest, verifyRequest } from "./signature.js";
import { escapeSlack, slackToPlain } from "./slackText.js";
import type { CallRecord, Store } from "./store.js";
import type { ThunderPhoneApi } from "./thunderphone.js";
import { TurnBatcher, formatTurns } from "./turns.js";

// Posts a message in a Slack thread.
export type PostToSlack = (channel: string, threadTs: string, text: string) => Promise<void>;

export interface SlackMessage {
  // "mention" for app_mention events, "message" for message events.
  source: "mention" | "message";
  channelType: string | undefined; // "im" for direct messages
  user: string;
  text: string; // as Slack sends it, with <@mentions> and &amp; escapes
  channel: string;
  ts: string;
  threadTs: string | undefined;
}

export interface HttpResult {
  status: number;
  body: unknown;
}

const WHISPER_MAX_CHARS = 1000;
const TRANSCRIPT_SNIPPET_LINES = 6;

type BotConfig = Pick<
  Config,
  | "allowedSlackUserIds"
  | "webhookSecret"
  | "toolSecret"
  | "fromNumber"
  | "agentId"
  | "ownerName"
  | "contacts"
  | "askOwnerWaitSeconds"
  | "turnBatchSeconds"
  | "thunderphoneAppUrl"
>;

export class Bot {
  readonly turns: TurnBatcher;
  readonly questions = new PendingQuestions();

  constructor(
    private readonly config: BotConfig,
    private readonly store: Store,
    private readonly api: ThunderPhoneApi,
    private readonly post: PostToSlack,
  ) {
    this.turns = new TurnBatcher(async (callId, lines) => {
      const call = this.store.getCall(callId);
      if (call) await this.post(call.channel, call.threadTs, formatTurns(lines));
    }, config.turnBatchSeconds * 1000);
  }

  // ---- Slack messages -------------------------------------------------------

  async onSlackMessage(message: SlackMessage): Promise<void> {
    const root = message.threadTs ?? message.ts;
    const call = this.store.getCallByThread(message.channel, root);

    let action: "reply" | "command" | undefined;
    if (call && message.threadTs) {
      // A reply in a call's thread. In a channel, a reply that @mentions the
      // bot arrives as both an app_mention and a message event: use the
      // message event only. Skip the message that started the call, and
      // replies from people who aren't allowed (others may chat in the thread).
      if (message.source === "message" && message.ts !== call.startTs && this.isAllowed(message.user)) {
        action = "reply";
      }
    } else if (message.source === "mention" || message.channelType === "im") {
      // New requests come from @mentions and direct messages only.
      action = "command";
    }
    if (!action) return;

    // Slack can deliver an event more than once.
    if (!this.store.markSeen(`slack:${message.source}:${message.channel}:${message.ts}`)) return;

    const text = slackToPlain(message.text);
    if (action === "reply") await this.onThreadReply(call!, text);
    else await this.onCommand(message, root, text);
  }

  private async onCommand(message: SlackMessage, threadTs: string, text: string): Promise<void> {
    const say = (reply: string) => this.post(message.channel, threadTs, reply);
    if (!this.isAllowed(message.user)) {
      await say("Sorry, you're not set up to place calls with this bot.");
      return;
    }
    const command = parseCallCommand(text, this.config.contacts);
    if (!command.ok) {
      await say(escapeSlack(command.error));
      return;
    }

    const owner = this.config.ownerName;
    const result = await this.api.startCall({
      fromNumber: this.config.fromNumber,
      toNumber: command.toNumber,
      agentId: this.config.agentId,
      context: owner ? `${owner} asked: ${command.task}` : command.task,
      // The Slack message identifies the request, so a retried event can't
      // place a second call.
      idempotencyKey: `slack-${message.channel}-${message.ts}`,
    });
    if (!result.ok) {
      await say(`Couldn't start the call: ${escapeSlack(result.message)}`);
      return;
    }
    if (result.replay && this.store.getCall(result.callId)) return;

    this.store.saveCall({
      callId: result.callId,
      channel: message.channel,
      threadTs,
      startTs: message.ts,
      toNumber: command.toNumber,
      ended: false,
      createdAt: Date.now(),
    });
    const who = command.label === command.toNumber ? command.toNumber : `${command.label} (${command.toNumber})`;
    await say(
      `:telephone_receiver: Calling ${escapeSlack(who)}… (call ${result.callId})\n` +
        "Reply in this thread to guide the agent while the call is live.",
    );
  }

  private async onThreadReply(call: CallRecord, text: string): Promise<void> {
    const say = (reply: string) => this.post(call.channel, call.threadTs, reply);
    if (!text) return;
    if (call.ended) {
      await say("This call has ended, so the agent didn't get that.");
      return;
    }

    // A reply to the agent's question answers it.
    if (this.questions.answer(call.callId, text)) {
      await say(":white_check_mark: Passed your answer to the agent.");
      return;
    }

    // Otherwise it's a whisper: guidance only the agent hears.
    if (text.length > WHISPER_MAX_CHARS) {
      await say(`That's ${text.length} characters; a whisper can be at most ${WHISPER_MAX_CHARS}. Please shorten it.`);
      return;
    }
    const result = await this.api.whisper(call.callId, text);
    if (result === "sent") {
      await say(":speech_balloon: Whispered to the agent.");
    } else if (result === "ended") {
      this.store.markEnded(call.callId);
      await say("The call has ended, so the agent didn't get that.");
    } else {
      await say(`Couldn't reach the agent: ${escapeSlack(result.error)}`);
    }
  }

  // ---- ThunderPhone webhooks (telephony.turn, telephony.complete) ----------

  async handleWebhook(req: SignedRequest): Promise<HttpResult> {
    if (!verifyRequest(req, this.config.webhookSecret)) {
      return { status: 401, body: { error: "invalid signature" } };
    }
    let event: { event_id?: string; type?: string; data?: Record<string, unknown> };
    try {
      event = JSON.parse(req.rawBody.toString("utf8"));
    } catch {
      return { status: 400, body: { error: "invalid JSON" } };
    }

    // Only events for calls this bot placed; anything else is acknowledged
    // and dropped without being recorded.
    const data = event.data ?? {};
    const call = this.store.getCall(Number(data.call_id));
    if (!call || (event.type !== "telephony.turn" && event.type !== "telephony.complete")) {
      return { status: 200, body: { ok: true, ignored: true } };
    }
    const eventId = event.event_id;
    if (eventId && !this.store.markSeen(`event:${eventId}`)) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }

    try {
      if (event.type === "telephony.turn") this.onTurn(call, data);
      else await this.onComplete(call, data);
      return { status: 200, body: { ok: true } };
    } catch (error) {
      // Let ThunderPhone retry the delivery.
      if (eventId) this.store.forget(`event:${eventId}`);
      console.error("Webhook handling failed", error);
      return { status: 500, body: { error: "handler failed" } };
    }
  }

  private onTurn(call: CallRecord, data: Record<string, unknown>): void {
    if (call.ended) return; // a straggler after the call finished
    this.turns.add({
      callId: call.callId,
      position: Number(data.position),
      role: String(data.role ?? ""),
      text: String(data.text ?? ""),
    });
  }

  private async onComplete(call: CallRecord, data: Record<string, unknown>): Promise<void> {
    // Mark the call ended first, so turns and replies arriving meanwhile are dropped.
    this.store.markEnded(call.callId);
    this.questions.cancel(call.callId);
    const streamedLines = this.turns.hasLines(call.callId);
    await this.turns.close(call.callId);
    await this.post(call.channel, call.threadTs, this.completionMessage(call, data, streamedLines));
  }

  // Everything in `data` except our own link is escaped: summaries and
  // transcripts repeat what the other person said.
  private completionMessage(call: CallRecord, data: Record<string, unknown>, streamedLines: boolean): string {
    const failed = data.status === "failed";
    const details = [
      failed ? ":x: Call failed" : ":checkered_flag: Call ended",
      typeof data.end_reason === "string" ? `reason: ${data.end_reason}` : null,
      typeof data.answered_by === "string" ? `answered by: ${data.answered_by}` : null,
      typeof data.duration_seconds === "number" ? formatDuration(data.duration_seconds) : null,
    ].filter(Boolean);
    const parts = [escapeSlack(details.join(" · "))];

    if (typeof data.summary === "string" && data.summary.trim()) {
      parts.push(`*Summary:* ${escapeSlack(data.summary.trim())}`);
    }
    const collected = extractedFields(data.extracted_data);
    if (collected) parts.push(`*Collected:*\n${collected}`);
    // Without live turns (recording off, or the endpoint isn't subscribed to
    // telephony.turn), show the end of the transcript instead.
    if (!streamedLines) {
      const snippet = transcriptSnippet(data.transcripts);
      if (snippet) parts.push(`*Last lines:*\n${snippet}`);
    }
    parts.push(`<${this.config.thunderphoneAppUrl}/dashboard/call-history/${call.callId}|Open the call in ThunderPhone>`);
    return parts.join("\n");
  }

  // ---- ask_owner tool -------------------------------------------------------

  // `signal` aborts when ThunderPhone closes the request (it stopped waiting),
  // so the question no longer catches the next reply.
  async handleAskOwner(req: SignedRequest, signal?: AbortSignal): Promise<HttpResult> {
    const callIdHeader = req.headers["x-thunderphone-call-id"];
    // The dashboard's "Validate & Save" sends a test request with no call.
    // Depending on the request format it is unsigned or carries the call id
    // "test-request". Answer it without doing anything.
    const unsignedTest = !req.headers["x-thunderphone-signature-v2"] && !callIdHeader;
    if (unsignedTest || (callIdHeader === "test-request" && verifyRequest(req, this.config.toolSecret))) {
      return { status: 200, body: { answer: null, note: "Test request. ask_owner only works on a live call." } };
    }
    // Tool requests are signed with the organization's webhook secret.
    if (!verifyRequest(req, this.config.toolSecret)) {
      return { status: 401, body: { error: "invalid signature" } };
    }

    let questionText = "";
    try {
      const args = JSON.parse(req.rawBody.toString("utf8") || "{}") as { question?: unknown };
      questionText = typeof args.question === "string" ? args.question.trim() : "";
    } catch {
      return { status: 400, body: { error: "invalid JSON" } };
    }

    const call = this.store.getCall(Number(callIdHeader));
    if (!call || call.ended) {
      return { status: 200, body: { answer: null, note: UNREACHABLE_NOTE } };
    }
    if (!questionText) {
      return { status: 200, body: { answer: null, note: "Call ask_owner with a short question." } };
    }

    const waitSeconds = this.config.askOwnerWaitSeconds;
    // Register the wait before posting, so even an instant reply is caught.
    const question = this.questions.wait(call.callId, waitSeconds * 1000);
    signal?.addEventListener("abort", question.cancel, { once: true });
    if (signal?.aborted) question.cancel();
    try {
      await this.post(
        call.channel,
        call.threadTs,
        `:raising_hand: *The agent asks:* ${escapeSlack(questionText)}\n` +
          `Reply in this thread to answer. The agent waits up to ${Math.round(waitSeconds)} seconds.`,
      );
    } catch (error) {
      question.cancel();
      console.error(`Posting the question for call ${call.callId} failed`, error);
      return { status: 200, body: { answer: null, note: UNREACHABLE_NOTE } };
    }

    const outcome = await question.outcome;
    if (outcome.answer !== null) return { status: 200, body: { answer: outcome.answer } };

    // Tell the thread only when the wait ran out, not when the call ended,
    // ThunderPhone gave up or a newer question replaced this one.
    if (outcome.reason === "timeout") {
      await this.post(
        call.channel,
        call.threadTs,
        ":hourglass: No answer in time, so the agent will offer to take a message. " +
          "A reply here still reaches the agent as a whisper while the call is live.",
      ).catch((error) => console.error("Posting the timeout note failed", error));
    }
    return { status: 200, body: { answer: null, note: "No reply yet. Offer to take a message." } };
  }

  private isAllowed(user: string): boolean {
    return this.config.allowedSlackUserIds.has(user);
  }
}

const UNREACHABLE_NOTE = "The owner can't be reached on this call. Offer to take a message.";

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

// The agent's data-to-collect fields from telephony.complete, one per line.
function extractedFields(extracted: unknown): string {
  const fields = (extracted as { fields?: unknown } | null)?.fields;
  if (typeof fields !== "object" || fields === null) return "";
  return Object.entries(fields)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([name, value]) => `• ${escapeSlack(name)}: ${escapeSlack(typeof value === "string" ? value : JSON.stringify(value))}`)
    .join("\n");
}

// The last few spoken lines of a telephony.complete transcript.
function transcriptSnippet(transcripts: unknown): string {
  if (!Array.isArray(transcripts)) return "";
  return transcripts
    .filter(
      (entry) =>
        (entry?.role === "user" || entry?.role === "model") &&
        entry?.content_type === "text/plain" &&
        typeof entry?.content === "string" &&
        entry.content.trim(),
    )
    .slice(-TRANSCRIPT_SNIPPET_LINES)
    .map((entry) => `*${entry.role === "model" ? "Agent" : "Them"}:* ${escapeSlack(entry.content.trim())}`)
    .join("\n");
}
