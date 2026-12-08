import crypto from "node:crypto";
import { vi } from "vitest";
import { Bot } from "../src/bot.js";
import type { SignedRequest } from "../src/signature.js";
import { Store } from "../src/store.js";
import type { ThunderPhoneApi } from "../src/thunderphone.js";

export const WEBHOOK_SECRET = "whsec_endpoint_test";
export const TOOL_SECRET = "whsec_org_test";
export const OWNER = "U_OWNER";

export function signedRequest(
  secret: string,
  body: unknown,
  options: { path?: string; headers?: Record<string, string>; t?: number } = {},
): SignedRequest {
  const rawBody = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const path = options.path ?? "/thunderphone/webhook";
  const t = options.t ?? Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac("sha256", secret).update(`${t}\nPOST\n${path}\n`).update(rawBody).digest("hex");
  return {
    method: "POST",
    path,
    rawBody,
    headers: { "x-thunderphone-signature-v2": `t=${t},v1=${v1}`, ...options.headers },
  };
}

export function toolRequest(callId: number | string, args: unknown, secret = TOOL_SECRET): SignedRequest {
  return signedRequest(secret, args, {
    path: "/thunderphone/tools/ask-owner",
    headers: { "x-thunderphone-call-id": String(callId) },
  });
}

// An ask_owner request in the "retell" request format: the call id is inside
// the signed body. ThunderPhone also sends it in the header.
export function signedToolRequest(
  callId: number | string,
  args: unknown,
  options: { headerCallId?: string | null; secret?: string } = {},
): SignedRequest {
  const headerCallId = options.headerCallId === undefined ? String(callId) : options.headerCallId;
  return signedRequest(
    options.secret ?? TOOL_SECRET,
    { name: "ask_owner", call: { call_id: String(callId), direction: "outbound" }, args },
    {
      path: "/thunderphone/tools/ask-owner",
      headers: headerCallId === null ? {} : { "x-thunderphone-call-id": headerCallId },
    },
  );
}

export function turnEvent(callId: number, position: number, text: string, eventId = `evt-${callId}-${position}`) {
  return {
    data: { call_id: callId, position, role: position % 2 ? "user" : "assistant", text, entry_type: "completion" },
    event_id: eventId,
    type: "telephony.turn",
  };
}

export function makeBot(overrides: Partial<ConstructorParameters<typeof Bot>[0]> = {}) {
  const store = new Store();
  const posts: { channel: string; threadTs: string; text: string }[] = [];
  // Each post gets a Slack-style ts: 2000.0001, 2000.0002, ...
  // Set slack.failNext to make the next Slack post throw.
  const slack = { failNext: false };
  const api = {
    startCall: vi.fn<ThunderPhoneApi["startCall"]>(async () => ({ ok: true as const, callId: 987, replay: false })),
    whisper: vi.fn<ThunderPhoneApi["whisper"]>(async () => "sent" as const),
    deliverToolResult: vi.fn<ThunderPhoneApi["deliverToolResult"]>(async () => "accepted" as const),
  };
  const bot = new Bot(
    {
      allowedSlackUserIds: new Set([OWNER]),
      webhookSecret: WEBHOOK_SECRET,
      toolSecret: TOOL_SECRET,
      fromNumber: "+15551234567",
      agentId: 12,
      ownerName: "Matthew",
      contacts: { comcast: "+18005550100" },
      toolHoldTimeoutSeconds: 600,
      turnBatchSeconds: 4,
      thunderphoneAppUrl: "https://app.thunderphone.com",
      requireMention: false,
      requireSignedCallId: false,
      ...overrides,
    },
    store,
    api,
    async (channel, threadTs, text) => {
      if (slack.failNext) {
        slack.failNext = false;
        throw new Error("Slack is down");
      }
      posts.push({ channel, threadTs, text });
      return `2000.${String(posts.length).padStart(4, "0")}`;
    },
  );
  return { bot, store, api, posts, slack };
}

// A call this bot placed, mapped to thread C1/1000.0001.
export function withCall(store: Store, callId = 987) {
  store.saveCall({
    callId,
    channel: "C1",
    threadTs: "1000.0001",
    startTs: "1000.0001",
    toNumber: "+18005550100",
    ended: false,
    createdAt: Date.now(),
  });
}
