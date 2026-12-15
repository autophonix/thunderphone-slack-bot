# ThunderPhone Slack bot (starter)

A small Slack bot that runs your ThunderPhone voice agent from Slack. It
implements the guide
[Run calls from Slack or a chat app](https://thunderphone.com/docs/guides/run-calls-from-slack).
The template's home is the public repository
[github.com/autophonix/thunderphone-slack-bot](https://github.com/autophonix/thunderphone-slack-bot):
fork it, deploy it, and change it to suit your team.

- **Start a call.** DM the bot, or @mention it in a channel:
  `call +18005550100 get the outage ETA for account 4471`, or
  `call comcast get the outage ETA` with `comcast` saved in `CONTACTS`.
  The bot places the call with the task as the call's `context` and replies
  "Calling…" in a thread.
- **Follow it live.** What the agent and the other person say appears in
  the thread every few seconds.
- **Steer it.** Reply in the thread while the call is live, and the bot
  sends your reply to the agent as a whisper: only the agent hears it.
- **Answer the agent's questions.** When the agent uses the `ask_owner`
  tool, the question appears in the thread and the other person hears hold
  music, for up to 10 minutes. Your next reply is the answer.
- **Read the result.** When the call ends, the bot posts the outcome, the
  summary and a link to the call.

Only the Slack users in `ALLOWED_SLACK_USER_IDS` can start calls or steer
them.

## How it works

One Node.js 22 server (TypeScript, [Bolt for JavaScript](https://slack.dev/bolt-js)
in HTTP mode) serves these routes:

| Route | Called by | Does |
|---|---|---|
| `POST /slack/events` | Slack | Messages and @mentions. Bolt checks Slack's signature and acknowledges at once; the work runs afterwards |
| `POST /thunderphone/webhook` | ThunderPhone webhook endpoint | `telephony.turn`: lines posted to the thread in batches. `telephony.complete`: the result |
| `POST /thunderphone/tools/ask-owner` | Your agent's `ask_owner` tool | Posts the question and answers at once with a pending result. The next reply in the thread goes back with `POST /v1/calls/{id}/tool-results` |
| `GET /healthz` | Your host | Health check |

ThunderPhone requests are checked with
[Signature V2](https://thunderphone.com/docs/guides/verify-webhook-signatures)
and rejected with `401` if the signature is wrong or more than five minutes
old. Webhooks are deduplicated by `event_id`, and turns are ordered by
`position`. Events for calls the bot didn't place are ignored. Text that
comes from the call (what the other person said, the agent's question, the
summary) is escaped before it is posted, so it can't ping a channel or
disguise a link.

The bot keeps which thread belongs to which call, and the question the
agent is waiting on, in a JSON file (`STORE_PATH`) for 30 days, so a
redeploy during a hold doesn't lose the question.

| File | What's in it |
|---|---|
| `src/index.ts` | Slack and HTTP wiring |
| `src/bot.ts` | What happens for each message, webhook and tool request |
| `src/commands.ts` | Parsing `call <number or contact> <task>` |
| `src/turns.ts` | Batching live call lines |
| `src/signature.ts` | Signature V2 check |
| `src/slackText.ts` | Escaping text for Slack, and reading Slack's message format |
| `src/thunderphone.ts` | `POST /v1/call`, `POST /v1/calls/{id}/whisper` and `POST /v1/calls/{id}/tool-results` |
| `src/store.ts` | The thread, question and event store |

## Set up

You need a ThunderPhone organization with an API key, an outbound-enabled
number and an agent, a Slack workspace where you can create apps, and a host
with a public HTTPS address. The steps below use Railway.

### 1. Create the Slack app

1. At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New
   App → From a manifest**, pick your workspace and paste
   [`slack-app-manifest.yml`](slack-app-manifest.yml). Leave
   `YOUR-BOT-URL` for now; you set the real address in step 4.
2. **Install to Workspace**. Copy the **Bot User OAuth Token** (`xoxb-…`,
   under OAuth & Permissions) and the **Signing Secret** (under Basic
   Information).

The manifest asks for these bot scopes: `chat:write`, `app_mentions:read`,
`im:history`, `channels:history` and `groups:history`, and subscribes to
`app_mention`, `message.im`, `message.channels` and `message.groups`. The
App Home messages tab is on so people can DM the bot. Invite the bot to any
channel where you want to use it (`/invite @Phone Agent`).

### 2. Deploy to Railway

1. Fork [autophonix/thunderphone-slack-bot](https://github.com/autophonix/thunderphone-slack-bot)
   (or copy it into a repository of your own), then in Railway choose
   **New Project → Deploy from GitHub repo**. Railway runs `npm run build`
   and `npm start`, on Node.js 22 as `engines` in `package.json` and
   `.nvmrc` ask. Set `NODE_VERSION=22` if your builder ignores them.
2. Under **Settings → Networking**, generate a public domain, such as
   `my-bot.up.railway.app`.
3. Add a volume mounted at `/data` and set `STORE_PATH=/data/store.json`, so
   call threads survive a redeploy.
4. Set the variables below. The ThunderPhone secrets come from the next
   step; deploy again once you have them. The bot exits at start if a
   required variable is missing or the Slack token is wrong.

| Variable | Required | Value |
|---|---|---|
| `SLACK_BOT_TOKEN` | yes | Bot User OAuth Token |
| `SLACK_SIGNING_SECRET` | yes | Slack app Signing Secret |
| `ALLOWED_SLACK_USER_IDS` | yes | Comma-separated Slack member IDs that may place and steer calls |
| `THUNDERPHONE_API_KEY` | yes | From **Organization Settings → Keys** |
| `THUNDERPHONE_FROM_NUMBER` | yes | Your outbound-enabled number, in E.164 |
| `THUNDERPHONE_AGENT_ID` | no | The agent to use. Empty uses the number's outbound agent |
| `THUNDERPHONE_WEBHOOK_SECRET` | yes | The webhook endpoint's secret (step 3) |
| `THUNDERPHONE_TOOL_SECRET` | yes | The organization webhook secret, which signs tool requests (step 3) |
| `OWNER_NAME` | no | Who the agent works for. Each task is sent as `<name> asked: <task>` |
| `CONTACTS` | no | JSON of names to numbers, such as `{"comcast": "+18005550100"}` |
| `TOOL_HOLD_TIMEOUT_SECONDS` | no | Default `600`. The `ask_owner` tool's `spec.timeout`; keep the two equal |
| `TURN_BATCH_SECONDS` | no | Default `4` |
| `REQUIRE_MENTION` | no | Default `false`. `true`: in channels, only thread replies that @mention the bot reach the call; see [Privacy](#privacy-channel-messages) |
| `REQUIRE_SIGNED_CALL_ID` | no | Default `false`. `true`: `ask_owner` refuses requests whose call id isn't signed (connections still on `request_format` `standard`) |
| `STORE_PATH` | no | Default `./data/store.json` |
| `PORT` | no | Railway sets it |

[`.env.example`](.env.example) has the same list with comments.

### 3. Set up ThunderPhone

The examples use `https://my-bot.up.railway.app`; use your own address.

**Webhook endpoint.** Create an endpoint scoped to the agent the bot calls
with (`agent_id`; the agent in `THUNDERPHONE_AGENT_ID`, or the number's
outbound agent), so it receives that agent's calls and not every call in
your organization. List both events by name: turn events go only to
endpoints that name `telephony.turn`.

```bash
curl -X POST https://api.thunderphone.com/v1/developer/webhook-endpoints \
  -H "Authorization: Bearer $THUNDERPHONE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "label":    "Slack bot",
    "url":      "https://my-bot.up.railway.app/thunderphone/webhook",
    "agent_id": 12,
    "events":   ["telephony.turn", "telephony.complete"]
  }'
```

The response's `secret` is shown once: set it as
`THUNDERPHONE_WEBHOOK_SECRET`.

**Tool secret.** Tool requests are signed with a different secret, your
organization's webhook secret. Read it and set it as
`THUNDERPHONE_TOOL_SECRET`:

```bash
curl https://api.thunderphone.com/v1/webhook \
  -H "Authorization: Bearer $THUNDERPHONE_API_KEY"
```

**The `ask_owner` API connection.** The tool runs in hold mode: the bot
posts the question to the call's thread and answers at once with
`{"status": "pending", "request_id": "..."}`. The agent says one line,
such as "Let me check with Matthew", and the other person hears hold music.
When you reply in the thread, the bot sends your reply with
[`POST /v1/calls/{call_id}/tool-results`](https://thunderphone.com/docs/api-reference/calls#deliver-a-tool-result)
as `{"answer": "...", "answered_by": "<Slack member ID>"}`; the music fades
out and the agent carries on with your answer. If nobody replies within
the tool's `timeout`, the agent is told no answer came and offers next
steps, such as taking a message.

Create the connection through the API, with `spec.wait_mode` `"hold"` and
`spec.timeout` `600` (the longest hold; without a timeout a hold ends after
the default 20 seconds). The dashboard's API connection editor has neither
field. Then attach it to the agent (agent builder → API connections) and
deploy the agent.

```bash
curl -X POST https://api.thunderphone.com/v1/integrations \
  -H "Authorization: Bearer $THUNDERPHONE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "display_name": "Ask the owner in Slack",
    "spec": {
      "type": "function",
      "function": {
        "name": "ask_owner",
        "description": "Ask Matthew a question in Slack. The person you are talking to is put on hold until he replies, for up to ten minutes. Use it when you need his decision or information only he has. Returns {\"answer\": \"...\"}, or {\"answer\": null, \"note\": \"...\"} when he cannot be reached; then follow the note.",
        "parameters": {
          "type": "object",
          "properties": {
            "question": {
              "type": "string",
              "description": "One short question Matthew can answer without context, such as: They can do Tuesday at 10 or Thursday at 2. Which one?"
            }
          },
          "required": ["question"]
        }
      },
      "wait_mode": "hold",
      "timeout": 600
    },
    "endpoint_url": "https://my-bot.up.railway.app/thunderphone/tools/ask-owner",
    "endpoint_method": "POST",
    "request_format": "retell"
  }'
```

`request_format` `retell` puts the call id inside the signed body
(`{"name", "call": {"call_id", ...}, "args": {"question"}}`), and the bot
picks the call and its Slack thread from that value only. With the
`standard` format the call id travels only in the `X-ThunderPhone-Call-ID`
header, which no signature covers. The bot still accepts that, with a
warning in its log, until **2027-03-01**; set `REQUIRE_SIGNED_CALL_ID=true`
to refuse it now. To switch an existing connection, send
`{"request_format": "retell"}` with
`PATCH /v1/integrations/$INTEGRATION_ID`.

Upgrading from an earlier version of this bot? Switch the connection to hold
mode before you deploy this one: without it the agent takes the pending reply
as its answer straight away, and your replies only reach it as whispers.

To switch an existing `ask_owner` connection to hold mode, read it, add the
two keys to its `spec`, and send the whole `spec` back with `PATCH`
(`$INTEGRATION_ID` is its `id`; this uses `jq`):

```bash
curl -s https://api.thunderphone.com/v1/integrations/$INTEGRATION_ID \
  -H "Authorization: Bearer $THUNDERPHONE_API_KEY" \
  | jq '{spec: (.spec + {wait_mode: "hold", timeout: 600})}' \
  | curl -X PATCH https://api.thunderphone.com/v1/integrations/$INTEGRATION_ID \
      -H "Authorization: Bearer $THUNDERPHONE_API_KEY" \
      -H "Content-Type: application/json" \
      -d @-
```

If you edit the connection in the dashboard later, check with
`GET /v1/integrations/{id}` that `spec.wait_mode` is still `"hold"` and
`spec.timeout` still 600. If you set a shorter `timeout`, set
`TOOL_HOLD_TIMEOUT_SECONDS` to the same number: after that long the bot
drops the question, and a later reply goes to the agent as a whisper. The
dashboard's **Validate & Save** sends a test request without a call; the
bot answers it with a no-op so the connection saves.

Hold music doesn't always play:

- When the agent is talking to a phone menu or a voicemail box, it gives
  short spoken updates instead, since music could be heard as a reply. The
  answer still arrives the same way.
- A full-duplex agent doesn't hold: it gets the pending reply as the tool's
  result straight away, and your answer then reaches it only as a whisper.
  Give `ask_owner` to an agent that isn't full-duplex.

**Agent prompt.** Add lines like these to the agent's prompt:

```text
When you need Matthew's decision, use ask_owner with a short question.
Tell the person you're checking with Matthew and putting them on hold.
If there's no answer, offer to take a message or have Matthew call back.
```

**Agent settings.**

- Live lines need call recording on (organization **General → Call
  recording & AI disclosure**, and the agent's **Advanced** tab). Calls
  without recording send no `telephony.turn` events and no summary; the bot
  still posts the outcome.
- For a summary, turn on **Generate a call summary** under **Data to
  collect**. The summary is only in `telephony.complete` when the agent's
  **Wait for extracted data before sending the call-finished webhook**
  setting waits for it.

### 4. Point Slack at the bot

In the Slack app's **Event Subscriptions**, set the Request URL to
`https://my-bot.up.railway.app/slack/events`. Slack checks it right away,
so the bot must be running. Then DM the bot:

```text
call +18005550100 ask what time they close today
```

## Run it locally

Needs Node.js 22.12 or later (Node 20 is end-of-life).

```bash
npm install
cp .env.example .env   # fill it in
npm run dev            # http://localhost:3000
npm test
```

Slack and ThunderPhone need to reach your machine: use a tunnel such as
ngrok, and use its address in steps 3 and 4.

## Privacy: channel messages

To take unmentioned thread replies, the app subscribes to `message.channels`
and `message.groups`, so Slack sends it every message in channels it is a
member of, not only call threads. The bot ignores messages outside call
threads and keeps nothing from them, but they still reach your server. Keep
it in as few channels as you need, or require an @mention:

1. Set `REQUIRE_MENTION=true`. In channels, a thread reply then reaches the
   call only when it @mentions the bot (`@Phone Agent offer $20`), and the
   bot's "Reply in this thread" prompts (call start and `ask_owner`
   questions) say to @mention it. Direct messages work as before.
2. In the Slack app, remove the `message.channels` and `message.groups`
   bot events and the `channels:history` and `groups:history` scopes
   (see the note in `slack-app-manifest.yml`), then reinstall the app.

## Limits

- A hold lasts at most **10 minutes** (`timeout` 600). For answers that may
  take longer, change `ask_owner` to return `{"status": "asked"}` and send
  the reply as a whisper when it comes; see
  [Answer by whisper](https://thunderphone.com/docs/guides/run-calls-from-slack#4-let-the-agent-ask-you).
- While the other person is on hold, the agent doesn't answer them. If they
  speak, the music keeps playing and the agent replies to it along with
  your answer.
- The bot keeps one open question per call: a newer question replaces an
  older one, and only the first reply answers it. Later replies are
  whispers.
- A whisper is at most **1000 characters**; the bot refuses longer replies.
- Turn events arrive at least once and can arrive out of order. The bot
  sorts each batch; a line that arrives after its batch went out is posted
  with the next one. The transcript in `telephony.complete` is the
  authoritative one.
- One process only: the store, open questions included, is a local file.
  For more than one instance, move it to a shared store.
- Calls follow the same rules as any outbound call. See
  [Outbound calling laws](https://thunderphone.com/docs/guides/outbound-calling-laws).
