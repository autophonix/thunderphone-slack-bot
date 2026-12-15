// The bot's behaviour, kept apart from Slack's and Express's wiring (index.ts)
// so it can be tested without either.
import { parseCallCommand } from "./commands.js";
import type { Config } from "./config.js";
import { type SignedRequest, verifyRequest } from "./signature.js";
import { escapeSlack, slackToPlain } from "./slackText.js";
import type { CallRecord, Store } from "./store.js";
import type { ThunderPhoneApi } from "./thunderphone.js";
import { TurnBatcher, formatTurns } from "./turns.js";

// Posts a message in a Slack thread and returns the new message's ts.
export type PostToSlack = (channel: string, threadTs: string, text: string) => Promise<string | undefined>;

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
  | "toolHoldTimeoutSeconds"
  | "turnBatchSeconds"
  | "thunderphoneAppUrl"
  | "requireMention"
  | "requireSignedCallId"
>;

export class Bot {
  readonly turns: TurnBatcher;

  // The newest question asked on each call, so a failed delivery only restores
  // a question no newer one has replaced.
  private readonly lastAsked = new Map<CallRecord["callId"], string>();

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
      // message event only, or with REQUIRE_MENTION the app_mention only, so
      // unmentioned channel chatter never reaches the call. Direct messages
      // have no app_mention event and always use the message event. Skip the
      // message that started the call, and replies from people who aren't
      // allowed (others may chat in the thread).
      const replySource = this.config.requireMention && message.channelType !== "im" ? "mention" : "message";
      if (message.source === replySource && message.ts !== call.startTs && this.isAllowed(message.user)) {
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
    if (action === "reply") await this.onThreadReply(call!, text, message.user);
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
      directMessage: message.channelType === "im",
    });
    const who = command.label === command.toNumber ? command.toNumber : `${command.label} (${command.toNumber})`;
    await say(
      `:telephone_receiver: Calling ${escapeSlack(who)}… (call ${result.callId})\n` +
        `${this.replyHint(message.channelType === "im")} to guide the agent while the call is live.`,
    );
  }

  private async onThreadReply(call: CallRecord, text: string, user: string): Promise<void> {
    const say = (reply: string) => this.post(call.channel, call.threadTs, reply);
    if (!text) return;
    if (call.ended) {
      await say("This call has ended, so the agent didn't get that.");
      return;
    }

    // The first reply to an open question answers it. Clear the question
    // first, so a second reply sent meanwhile goes to the agent as a whisper.
    const question = call.question;
    if (!question) return this.whisper(call, text, ":speech_balloon: Whispered to the agent.");
    this.store.setQuestion(call.callId, undefined);
    if (Date.now() - question.askedAt >= this.config.toolHoldTimeoutSeconds * 1000) {
      return this.whisper(call, text, STOPPED_WAITING);
    }

    const delivery = await this.api.deliverToolResult(call.callId, question.requestId, {
      answer: text,
      answered_by: user,
    });
    if (delivery === "accepted") {
      await say(":white_check_mark: Passed your answer to the agent.");
    } else if (delivery === "closed") {
      // The call ended, or the agent stopped waiting (the hold timed out).
      await this.whisper(call, text, STOPPED_WAITING);
    } else {
      // Keep the question open so the next reply tries again, unless the
      // agent asked a newer one meanwhile.
      if (!call.question && !call.ended && this.lastAsked.get(call.callId) === question.requestId) {
        this.store.setQuestion(call.callId, question);
      }
      console.error(`Delivering the answer for call ${call.callId} failed: ${delivery.error}`);
      await say(`Couldn't pass your answer to the agent: ${escapeSlack(delivery.error)}. Reply again to retry.`);
    }
  }

  // Sends guidance only the agent hears, and confirms with `sentNote`.
  private async whisper(call: CallRecord, text: string, sentNote: string): Promise<void> {
    const say = (reply: string) => this.post(call.channel, call.threadTs, reply);
    if (text.length > WHISPER_MAX_CHARS) {
      await say(`That's ${text.length} characters; a whisper can be at most ${WHISPER_MAX_CHARS}. Please shorten it.`);
      return;
    }
    const result = await this.api.whisper(call.callId, text);
    if (result === "sent") {
      await say(sentNote);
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
    // Mark the call ended first (which also drops an open question), so turns
    // and replies arriving meanwhile are dropped.
    this.store.markEnded(call.callId);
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

  // The tool runs in hold mode: post the question to the call's thread and
  // answer at once with a pending result. The caller hears hold music until
  // the reply is delivered with POST /v1/calls/{call_id}/tool-results
  // (onThreadReply), or until the tool's timeout.
  async handleAskOwner(req: SignedRequest): Promise<HttpResult> {
    const callIdHeader = req.headers["x-thunderphone-call-id"];
    // The dashboard's "Validate & Save" sends a test request with no call.
    // Depending on the request format it is unsigned or carries the call id
    // "test-request". Answer it without doing anything.
    const unsignedTest = !req.headers["x-thunderphone-signature-v2"] && !callIdHeader;
    if (unsignedTest) return TEST_REQUEST_RESULT;
    // Tool requests are signed with the organization's webhook secret.
    if (!verifyRequest(req, this.config.toolSecret)) {
      return { status: 401, body: { error: "invalid signature" } };
    }

    const parsed = parseToolRequest(req.rawBody);
    if (!parsed) return { status: 400, body: { error: "invalid JSON" } };

    // The call this question belongs to. Only a call id inside the signed
    // body is trusted: the X-ThunderPhone-Call-ID header is not covered by
    // the signature, so a captured request resent with another call's id in
    // the header would post the question to that call's thread.
    let callId: string | undefined;
    if (parsed.signedCallId !== undefined) {
      callId = parsed.signedCallId;
      if (callIdHeader !== undefined && callIdHeader !== callId) {
        console.error(`ask_owner: the call id header (${callIdHeader}) differs from the signed call id (${callId}); refused`);
        return { status: 400, body: { error: "call id mismatch" } };
      }
    } else if (callIdHeader === "test-request") {
      return TEST_REQUEST_RESULT;
    } else if (this.config.requireSignedCallId) {
      console.error(
        'ask_owner: refused a request without a signed call id. Set the API connection\'s request_format to "retell".',
      );
      return { status: 200, body: { answer: null, note: UNREACHABLE_NOTE } };
    } else {
      // Deprecated (2026-12-08): the "standard" request format carries the
      // call only in the unsigned header. Remove this path on 2027-03-01.
      console.warn(
        'ask_owner: using the unsigned X-ThunderPhone-Call-ID header. Set the API connection\'s request_format to "retell", ' +
          "then REQUIRE_SIGNED_CALL_ID=true. This fallback is removed on 2027-03-01.",
      );
      callId = callIdHeader;
    }
    if (callId === "test-request") return TEST_REQUEST_RESULT;

    const args = parsed.args as { question?: unknown };
    const questionText = typeof args.question === "string" ? args.question.trim() : "";

    // Anything but a pending reply reaches the agent as the tool's result.
    const call = callId && /^\d+$/.test(callId) ? this.store.getCall(Number(callId)) : undefined;
    if (!call || call.ended) {
      return { status: 200, body: { answer: null, note: UNREACHABLE_NOTE } };
    }
    if (!questionText) {
      return { status: 200, body: { answer: null, note: "Call ask_owner with a short question." } };
    }

    let questionTs: string | undefined;
    try {
      questionTs = await this.post(
        call.channel,
        call.threadTs,
        `:raising_hand: *The agent asks:* ${escapeSlack(questionText)}\n` +
          `${this.replyHint(call.directMessage ?? call.channel.startsWith("D"))} to answer. ` +
          `The other person is on hold for up to ${formatWait(this.config.toolHoldTimeoutSeconds)}.`,
      );
    } catch (error) {
      console.error(`Posting the question for call ${call.callId} failed`, error);
      return { status: 200, body: { answer: null, note: UNREACHABLE_NOTE } };
    }

    // The call may have ended while the question was being posted.
    if (call.ended) return { status: 200, body: { answer: null, note: "The call has ended." } };

    // One question per call: a newer one replaces any earlier one.
    const requestId = `q-${call.channel}-${questionTs ?? Date.now()}`;
    this.lastAsked.set(call.callId, requestId);
    this.store.setQuestion(call.callId, { requestId, askedAt: Date.now() });
    return { status: 200, body: { status: "pending", request_id: requestId } };
  }

  // How to reach the call from its thread. With REQUIRE_MENTION, channel
  // replies count only when they @mention the bot (see onSlackMessage), so the
  // prompt has to say so or answers are ignored while the caller waits on hold.
  // Direct messages never need the mention.
  private replyHint(directMessage: boolean): string {
    return this.config.requireMention && !directMessage
      ? "Reply in this thread and @mention me"
      : "Reply in this thread";
  }

  private isAllowed(user: string): boolean {
    return this.config.allowedSlackUserIds.has(user);
  }
}

const UNREACHABLE_NOTE = "The owner can't be reached on this call. Offer to take a message.";
const TEST_REQUEST_RESULT: HttpResult = {
  status: 200,
  body: { answer: null, note: "Test request. ask_owner only works on a live call." },
};

// Reads an ask_owner request body. With the API connection's request_format
// "retell", ThunderPhone sends {"name", "call": {"call_id", ...}, "args"} and
// signs those bytes, so the call id is authenticated. With "standard" the
// body is the arguments alone and the call id is only in a header.
// Returns undefined for a body that isn't a JSON object.
export function parseToolRequest(rawBody: Buffer): { args: Record<string, unknown>; signedCallId?: string } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString("utf8") || "{}");
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const envelope = body as { call?: { call_id?: unknown }; args?: unknown };
  const callId = envelope.call?.call_id;
  if ((typeof callId === "string" || typeof callId === "number") && typeof envelope.args === "object" && envelope.args !== null) {
    return { args: envelope.args as Record<string, unknown>, signedCallId: String(callId) };
  }
  return { args: body as Record<string, unknown> };
}
const STOPPED_WAITING = ":speech_balloon: The agent had stopped waiting for an answer, so I whispered your reply instead.";

function formatWait(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
}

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
