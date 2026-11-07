// Questions the agent has asked through the ask_owner tool and is still
// waiting on. The tool request stays open until someone replies in the
// call's thread, the wait runs out, or the question is cancelled (the call
// ended, ThunderPhone closed the request, or a newer question replaced it).
// Pending questions live in memory, so a restart drops them.

export type Outcome = { answer: string } | { answer: null; reason: "timeout" | "cancelled" };

export interface Question {
  outcome: Promise<Outcome>;
  // Cancels this question only; a newer question for the call is left alone.
  cancel(): void;
}

interface Pending {
  id: number;
  resolve: (outcome: Outcome) => void;
  timer: NodeJS.Timeout;
}

export class PendingQuestions {
  private pending = new Map<number, Pending>();
  private nextId = 1;

  wait(callId: number, waitMs: number): Question {
    // The agent waits on one tool at a time, but be safe: close any earlier question.
    this.cancel(callId);
    const id = this.nextId++;
    const outcome = new Promise<Outcome>((resolve) => {
      const timer = setTimeout(() => this.settle(callId, { answer: null, reason: "timeout" }, id), waitMs);
      this.pending.set(callId, { id, resolve, timer });
    });
    return { outcome, cancel: () => void this.settle(callId, { answer: null, reason: "cancelled" }, id) };
  }

  has(callId: number): boolean {
    return this.pending.has(callId);
  }

  // Returns true when a question was waiting and now has this answer.
  answer(callId: number, text: string): boolean {
    return this.settle(callId, { answer: text });
  }

  // Cancels whatever question the call has waiting.
  cancel(callId: number): void {
    this.settle(callId, { answer: null, reason: "cancelled" });
  }

  private settle(callId: number, outcome: Outcome, id?: number): boolean {
    const pending = this.pending.get(callId);
    if (!pending || (id !== undefined && pending.id !== id)) return false;
    clearTimeout(pending.timer);
    this.pending.delete(callId);
    pending.resolve(outcome);
    return true;
  }
}
