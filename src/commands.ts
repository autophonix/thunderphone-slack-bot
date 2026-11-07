// Parses "call <number or saved contact> <task>".
// Examples:
//   call +1 800 555 0100 get the outage ETA for account 4471
//   call comcast get the outage ETA for account 4471   (with "comcast" in CONTACTS)

export type ParsedCommand =
  | { ok: true; toNumber: string; label: string; task: string }
  | { ok: false; error: string };

export const USAGE =
  "Try `call <number or contact> <what the agent should do>`, for example " +
  "`call +18005550100 ask for the outage ETA on account 4471`.";

// `text` is plain text: run Slack messages through slackToPlain first.
export function parseCallCommand(text: string, contacts: Record<string, string>): ParsedCommand {
  const match = /^call\s+(.+)$/is.exec(text.trim());
  if (!match) return { ok: false, error: USAGE };
  const rest = match[1].trim();

  // A saved contact: the longest contact name the message starts with.
  const lower = rest.toLowerCase();
  const names = Object.keys(contacts).sort((a, b) => b.length - a.length);
  for (const name of names) {
    if (lower === name || lower.startsWith(`${name} `)) {
      const task = rest.slice(name.length).trim();
      if (!task) return { ok: false, error: `What should the agent do on the call? ${USAGE}` };
      return { ok: true, toNumber: contacts[name], label: name, task };
    }
  }

  // A phone number: digits with optional +, spaces, dashes, dots and brackets.
  const numberMatch = /^(\+?[\d\s().-]{7,}\d)\s+(.+)$/s.exec(rest);
  if (numberMatch) {
    const toNumber = numberMatch[1].replace(/[\s().-]/g, "");
    return { ok: true, toNumber, label: toNumber, task: numberMatch[2].trim() };
  }

  const firstWord = rest.split(/\s+/)[0];
  return {
    ok: false,
    error: `I don't have a number for "${firstWord}". Add it to CONTACTS or use a phone number. ${USAGE}`,
  };
}
