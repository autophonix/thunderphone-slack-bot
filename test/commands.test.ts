import { describe, expect, it } from "vitest";
import { parseCallCommand } from "../src/commands.js";
import { slackToPlain } from "../src/slackText.js";

const contacts = { comcast: "+18005550100", "dr smith": "+14155550123", dr: "+14155550999" };

describe("parseCallCommand", () => {
  it("reads a phone number and task, ignoring the bot mention", () => {
    expect(parseCallCommand(slackToPlain("<@U0BOT> call +1 (800) 555-0100 get the outage ETA"), contacts)).toEqual({
      ok: true,
      toNumber: "+18005550100",
      label: "+18005550100",
      task: "get the outage ETA",
    });
  });

  it("reads Slack's tel: links", () => {
    const parsed = parseCallCommand(slackToPlain("call <tel:+18005550100|+1 800 555 0100> ask about the bill"), contacts);
    expect(parsed).toMatchObject({ ok: true, toNumber: "+18005550100", task: "ask about the bill" });
  });

  it("looks up saved contacts, longest name first, case-insensitively", () => {
    expect(parseCallCommand("Call Comcast get the outage ETA", contacts)).toMatchObject({
      ok: true,
      toNumber: "+18005550100",
      label: "comcast",
    });
    expect(parseCallCommand("call dr smith move my appointment", contacts)).toMatchObject({
      toNumber: "+14155550123",
      task: "move my appointment",
    });
  });

  it("explains what's wrong", () => {
    expect(parseCallCommand("hello", contacts).ok).toBe(false);
    expect(parseCallCommand("call comcast", contacts)).toMatchObject({ ok: false });
    const unknown = parseCallCommand("call verizon ask about fees", contacts);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain('"verizon"');
  });
});
