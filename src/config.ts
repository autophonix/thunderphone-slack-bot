// Settings come from environment variables. See .env.example for each one.

export interface Config {
  port: number;
  slackBotToken: string;
  slackSigningSecret: string;
  allowedSlackUserIds: Set<string>;
  thunderphoneApiKey: string;
  thunderphoneApiUrl: string;
  thunderphoneAppUrl: string;
  // Signs webhook deliveries: the secret of your webhook endpoint.
  webhookSecret: string;
  // Signs tool requests: your organization's webhook secret (GET /v1/webhook).
  toolSecret: string;
  fromNumber: string;
  agentId: number | undefined;
  ownerName: string;
  contacts: Record<string, string>;
  // The ask_owner tool's spec.timeout. A question unanswered for this long
  // is dropped, so a later reply goes to the agent as a whisper instead.
  toolHoldTimeoutSeconds: number;
  turnBatchSeconds: number;
  storePath: string | undefined;
}

// The longest spec.timeout a tool in hold mode may have.
const MAX_HOLD_TIMEOUT_SECONDS = 600;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing environment variable ${name}`);
    return value;
  };

  // A whole number above 0, or the default when the variable is unset or empty.
  const positiveInteger = (name: string, fallback?: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a whole number above 0`);
    return value;
  };

  const holdTimeout = positiveInteger("TOOL_HOLD_TIMEOUT_SECONDS", MAX_HOLD_TIMEOUT_SECONDS)!;
  if (holdTimeout > MAX_HOLD_TIMEOUT_SECONDS) {
    throw new Error(`TOOL_HOLD_TIMEOUT_SECONDS can be at most ${MAX_HOLD_TIMEOUT_SECONDS}, the longest hold`);
  }

  return {
    port: positiveInteger("PORT", 3000)!,
    slackBotToken: required("SLACK_BOT_TOKEN"),
    slackSigningSecret: required("SLACK_SIGNING_SECRET"),
    allowedSlackUserIds: new Set(
      required("ALLOWED_SLACK_USER_IDS")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
    thunderphoneApiKey: required("THUNDERPHONE_API_KEY"),
    thunderphoneApiUrl: env.THUNDERPHONE_API_URL?.trim() || "https://api.thunderphone.com",
    thunderphoneAppUrl: env.THUNDERPHONE_APP_URL?.trim() || "https://app.thunderphone.com",
    webhookSecret: required("THUNDERPHONE_WEBHOOK_SECRET"),
    toolSecret: required("THUNDERPHONE_TOOL_SECRET"),
    fromNumber: required("THUNDERPHONE_FROM_NUMBER"),
    agentId: positiveInteger("THUNDERPHONE_AGENT_ID"),
    ownerName: env.OWNER_NAME?.trim() ?? "",
    contacts: parseContacts(env.CONTACTS),
    toolHoldTimeoutSeconds: holdTimeout,
    turnBatchSeconds: positiveInteger("TURN_BATCH_SECONDS", 4)!,
    storePath: env.STORE_PATH?.trim() || "./data/store.json",
  };
}

// CONTACTS is a JSON object of name -> phone number, for example
// {"comcast": "+18005550100", "dr smith": "+14155550123"}.
export function parseContacts(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("CONTACTS must be a JSON object of name to phone number");
  }
  const contacts: Record<string, string> = {};
  for (const [name, number] of Object.entries(parsed)) {
    if (typeof number !== "string") throw new Error(`CONTACTS: number for "${name}" must be a string`);
    contacts[name.trim().toLowerCase()] = number.trim();
  }
  return contacts;
}
