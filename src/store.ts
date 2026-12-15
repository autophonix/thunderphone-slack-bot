// A tiny persistent store: which Slack thread belongs to which call, the
// agent's open ask_owner question, and the webhook event ids already handled. It keeps everything in memory and
// writes a JSON file after each change, which is plenty for one bot process.
// Swap in Postgres or Redis if you run more than one instance.
import fs from "node:fs";
import path from "node:path";

export interface CallRecord {
  callId: number;
  channel: string;
  threadTs: string;
  // The Slack message that asked for the call (inside an existing thread it
  // differs from threadTs).
  startTs: string;
  toNumber: string;
  ended: boolean;
  createdAt: number; // ms since epoch
  // The call was started from a direct message (no @mention needed to reply).
  // Missing on records saved before this field existed.
  directMessage?: boolean;
  // The ask_owner question the agent is on hold for, if any.
  question?: PendingQuestion;
}

export interface PendingQuestion {
  // Our id for this question, sent back with the answer to
  // POST /v1/calls/{call_id}/tool-results.
  requestId: string;
  askedAt: number; // ms since epoch
}

interface Data {
  calls: CallRecord[];
  seenEvents: string[];
}

// Enough to dedupe retries, which arrive within 24 hours.
const MAX_SEEN_EVENTS = 20_000;
// Calls older than this are forgotten; their threads stop routing replies.
const KEEP_CALLS_MS = 30 * 24 * 60 * 60 * 1000;

export class Store {
  private calls = new Map<number, CallRecord>();
  private seen = new Set<string>();

  // With no file path the store lives in memory only (used by the tests).
  constructor(
    private readonly filePath?: string,
    private readonly now: () => number = Date.now,
  ) {
    if (filePath && fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8")) as Data;
      for (const call of data.calls) this.calls.set(call.callId, call);
      for (const id of data.seenEvents) this.seen.add(id);
      this.prune();
    }
  }

  saveCall(call: CallRecord): void {
    this.calls.set(call.callId, call);
    this.prune();
    this.persist();
  }

  getCall(callId: number): CallRecord | undefined {
    return this.calls.get(callId);
  }

  getCallByThread(channel: string, threadTs: string): CallRecord | undefined {
    for (const call of this.calls.values()) {
      if (call.channel === channel && call.threadTs === threadTs) return call;
    }
    return undefined;
  }

  // Ending a call also drops its open question.
  markEnded(callId: number): void {
    const call = this.calls.get(callId);
    if (call && (!call.ended || call.question)) {
      call.ended = true;
      delete call.question;
      this.persist();
    }
  }

  // Records the call's open question (one at a time), or clears it.
  setQuestion(callId: number, question: PendingQuestion | undefined): void {
    const call = this.calls.get(callId);
    if (!call) return;
    if (question) call.question = question;
    else delete call.question;
    this.persist();
  }

  // Returns true the first time an id is seen, false for a repeat.
  markSeen(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN_EVENTS) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.persist();
    return true;
  }

  // Undo markSeen when handling failed, so the sender's retry is processed.
  forget(id: string): void {
    if (this.seen.delete(id)) this.persist();
  }

  private prune(): void {
    const cutoff = this.now() - KEEP_CALLS_MS;
    for (const [callId, call] of this.calls) {
      if (call.createdAt < cutoff) this.calls.delete(callId);
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const data: Data = { calls: [...this.calls.values()], seenEvents: [...this.seen] };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, this.filePath);
  }
}
