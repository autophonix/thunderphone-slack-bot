import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/store.js";

const base = {
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_SIGNING_SECRET: "s",
  ALLOWED_SLACK_USER_IDS: "U1, U2",
  THUNDERPHONE_API_KEY: "k",
  THUNDERPHONE_WEBHOOK_SECRET: "w",
  THUNDERPHONE_TOOL_SECRET: "t",
  THUNDERPHONE_FROM_NUMBER: "+15551234567",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const config = loadConfig({ ...base, THUNDERPHONE_AGENT_ID: "" });
    expect(config).toMatchObject({ port: 3000, agentId: undefined, turnBatchSeconds: 4, toolHoldTimeoutSeconds: 600 });
    expect([...config.allowedSlackUserIds]).toEqual(["U1", "U2"]);
  });

  it("fails fast on bad numbers and missing values", () => {
    expect(() => loadConfig({ ...base, THUNDERPHONE_AGENT_ID: "abc" })).toThrow("THUNDERPHONE_AGENT_ID");
    expect(() => loadConfig({ ...base, TURN_BATCH_SECONDS: "0" })).toThrow("TURN_BATCH_SECONDS");
    expect(() => loadConfig({ ...base, PORT: "80.5" })).toThrow("PORT");
    expect(() => loadConfig({ ...base, TOOL_HOLD_TIMEOUT_SECONDS: "601" })).toThrow("TOOL_HOLD_TIMEOUT_SECONDS");
    expect(() => loadConfig({ ...base, TOOL_HOLD_TIMEOUT_SECONDS: "0" })).toThrow("TOOL_HOLD_TIMEOUT_SECONDS");
    expect(loadConfig({ ...base, TOOL_HOLD_TIMEOUT_SECONDS: "300" }).toolHoldTimeoutSeconds).toBe(300);
    expect(() => loadConfig({ ...base, THUNDERPHONE_API_KEY: "" })).toThrow("THUNDERPHONE_API_KEY");
  });
});

describe("Store", () => {
  it("reloads calls, open questions and seen events after a restart, and forgets calls older than 30 days", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "slack-bot-")), "store.json");
    const now = Date.UTC(2026, 10, 7);
    const call = (callId: number, ageDays: number) => ({
      callId,
      channel: "C1",
      threadTs: `${callId}.1`,
      startTs: `${callId}.1`,
      toNumber: "+18005550100",
      ended: false,
      createdAt: now - ageDays * 24 * 60 * 60 * 1000,
    });
    const first = new Store(file, () => now);
    first.saveCall(call(1, 31));
    first.saveCall(call(2, 1));
    first.markSeen("event:e1");
    // An open ask_owner question survives a restart too.
    first.setQuestion(2, { requestId: "q-C1-2.2", askedAt: now });

    const later = new Store(file, () => now);
    expect(later.getCall(2)).toEqual({ ...call(2, 1), question: { requestId: "q-C1-2.2", askedAt: now } });
    expect(later.getCallByThread("C1", "2.1")?.callId).toBe(2);
    expect(later.getCall(1)).toBeUndefined();
    expect(later.markSeen("event:e1")).toBe(false);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});
