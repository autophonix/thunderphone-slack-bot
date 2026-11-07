// Wires the bot to Slack (Bolt, HTTP mode) and serves ThunderPhone's
// webhook and tool requests from the same Express server.
//
//   POST /slack/events               Slack Events API (Bolt checks Slack's signature)
//   POST /thunderphone/webhook       telephony.turn and telephony.complete
//   POST /thunderphone/tools/ask-owner   the ask_owner API connection
//   GET  /healthz                    for your host's health check
import bolt from "@slack/bolt";
import express, { type Request, type Response } from "express";
import { Bot, type HttpResult, type SlackMessage } from "./bot.js";
import { loadConfig } from "./config.js";
import type { SignedRequest } from "./signature.js";
import { Store } from "./store.js";
import { ThunderPhoneClient } from "./thunderphone.js";

const { App, ExpressReceiver } = bolt;

const config = loadConfig();

// processBeforeResponse: false makes Bolt acknowledge each Slack event at
// once (Slack wants a reply within 3 seconds); the handlers run afterwards.
const receiver = new ExpressReceiver({
  signingSecret: config.slackSigningSecret,
  processBeforeResponse: false,
});
const app = new App({ token: config.slackBotToken, receiver });

const bot = new Bot(
  config,
  new Store(config.storePath),
  new ThunderPhoneClient(config.thunderphoneApiKey, config.thunderphoneApiUrl),
  async (channel, threadTs, text) => {
    await app.client.chat.postMessage({ channel, thread_ts: threadTs, text, unfurl_links: false });
  },
);

app.event("app_mention", async ({ event }) => {
  if (!event.user) return;
  await bot.onSlackMessage({
    source: "mention",
    channelType: undefined,
    user: event.user,
    text: event.text,
    channel: event.channel,
    ts: event.ts,
    threadTs: event.thread_ts,
  });
});

app.message(async ({ message }) => {
  // Plain user messages only: skip edits, deletions and bot posts (including our own).
  if (message.subtype !== undefined || "bot_id" in message) return;
  const incoming: SlackMessage = {
    source: "message",
    channelType: message.channel_type,
    user: message.user,
    text: message.text ?? "",
    channel: message.channel,
    ts: message.ts,
    threadTs: message.thread_ts,
  };
  await bot.onSlackMessage(incoming);
});

app.error(async (error) => {
  console.error("Slack handler error", error);
});

// Our routes need the raw body to check ThunderPhone's signature.
const raw = express.raw({ type: () => true, limit: "2mb" });

function toSignedRequest(req: Request): SignedRequest {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    headers[name] = Array.isArray(value) ? value[0] : value;
  }
  return {
    method: req.method,
    path: req.originalUrl, // the path and query as received
    headers,
    rawBody: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
  };
}

function send(res: Response, result: HttpResult): void {
  res.status(result.status).json(result.body);
}

receiver.router.post("/thunderphone/webhook", raw, async (req, res) => {
  send(res, await bot.handleWebhook(toSignedRequest(req)));
});

receiver.router.post("/thunderphone/tools/ask-owner", raw, async (req, res) => {
  // If ThunderPhone stops waiting and closes the request, cancel the question.
  const closed = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) closed.abort();
  });
  send(res, await bot.handleAskOwner(toSignedRequest(req), closed.signal));
});

receiver.router.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

await app.start(config.port);
console.log(`ThunderPhone Slack bot listening on port ${config.port}`);
