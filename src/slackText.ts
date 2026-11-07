// Converting text to and from Slack's message format.
// https://api.slack.com/reference/surfaces/formatting

// Escapes text we didn't write (what the other person said, the agent's
// question, API errors) so Slack shows it as plain text. Without this,
// "<!here>" pings the channel and "<https://evil.example|your bank>" shows as
// a disguised link.
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Turns an incoming Slack message into plain text: drops @mentions, unwraps
// phone numbers, links and channel names, and decodes &amp; &lt; &gt;.
export function slackToPlain(text: string): string {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/<(?:tel|mailto):([^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/<([^|>]+)\|([^>]+)>/g, (_match, target: string, label: string) =>
      target.startsWith("#") ? `#${label}` : `${label} (${target})`,
    )
    .replace(/<([^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}
