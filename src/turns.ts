import { escapeSlack } from "./slackText.js";

// Collects telephony.turn lines and posts them to the call's thread in
// batches, so a busy call reads as a few messages rather than dozens.
//
// Turns arrive at least once and possibly out of order. The webhook handler
// drops repeated event ids; this class also drops a repeated `position` and
// sorts each batch by `position` before posting. A line that arrives after
// its batch was posted goes out with the next batch.

export interface Turn {
  callId: number;
  position: number;
  role: string;
  text: string;
}

export type PostLines = (callId: number, lines: Turn[]) => Promise<void>;

interface CallBuffer {
  pending: Turn[];
  positions: Set<number>;
  timer?: NodeJS.Timeout;
  // Serializes posts so two flushes for one call never interleave.
  chain: Promise<void>;
}

export class TurnBatcher {
  private calls = new Map<number, CallBuffer>();

  constructor(
    private readonly postLines: PostLines,
    private readonly batchMs: number,
  ) {}

  add(turn: Turn): void {
    const buffer = this.buffer(turn.callId);
    if (buffer.positions.has(turn.position) || !turn.text.trim()) return;
    buffer.positions.add(turn.position);
    buffer.pending.push(turn);
    buffer.timer ??= setTimeout(() => void this.flush(turn.callId), this.batchMs);
  }

  // True when this call has posted (or buffered) at least one line.
  hasLines(callId: number): boolean {
    return (this.calls.get(callId)?.positions.size ?? 0) > 0;
  }

  // Posts whatever is buffered for the call now.
  flush(callId: number): Promise<void> {
    const buffer = this.calls.get(callId);
    if (!buffer) return Promise.resolve();
    clearTimeout(buffer.timer);
    buffer.timer = undefined;
    const lines = buffer.pending.splice(0).sort((a, b) => a.position - b.position);
    if (lines.length) {
      buffer.chain = buffer.chain
        .then(() => this.postLines(callId, lines))
        .catch((error) => console.error(`Posting turns for call ${callId} failed`, error));
    }
    return buffer.chain;
  }

  // Flushes and forgets a finished call.
  async close(callId: number): Promise<void> {
    await this.flush(callId);
    this.calls.delete(callId);
  }

  private buffer(callId: number): CallBuffer {
    let buffer = this.calls.get(callId);
    if (!buffer) {
      buffer = { pending: [], positions: new Set(), chain: Promise.resolve() };
      this.calls.set(callId, buffer);
    }
    return buffer;
  }
}

// The other person controls what they say, so their words are escaped.
export function formatTurns(lines: Turn[]): string {
  return lines
    .map((line) => `*${line.role === "assistant" ? "Agent" : "Them"}:* ${escapeSlack(line.text.trim())}`)
    .join("\n");
}
