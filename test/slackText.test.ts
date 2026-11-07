import { describe, expect, it } from "vitest";
import { escapeSlack, slackToPlain } from "../src/slackText.js";

describe("escapeSlack", () => {
  it("neutralizes pings and disguised links", () => {
    expect(escapeSlack("<!here> see <https://evil.example|your bank> & more")).toBe(
      "&lt;!here&gt; see &lt;https://evil.example|your bank&gt; &amp; more",
    );
  });
});

describe("slackToPlain", () => {
  it("drops mentions, unwraps links and decodes entities", () => {
    expect(slackToPlain("<@U0BOT> call <tel:+18005550100|+1 800 555 0100> re: A&amp;B &lt;urgent&gt;")).toBe(
      "call +18005550100 re: A&B <urgent>",
    );
    expect(slackToPlain("see <https://example.com/a|the form> and <https://example.com/b>")).toBe(
      "see the form (https://example.com/a) and https://example.com/b",
    );
    expect(slackToPlain("email <mailto:a@example.com|a@example.com> in <#C123|billing>")).toBe(
      "email a@example.com in #billing",
    );
  });
});
