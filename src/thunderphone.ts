// The three ThunderPhone API calls the bot makes.
// POST /v1/call:                   https://thunderphone.com/docs/api-reference/outbound-calls
// POST /v1/calls/{id}/whisper:     https://thunderphone.com/docs/api-reference/calls#whisper-to-the-agent
// POST /v1/calls/{id}/tool-results https://thunderphone.com/docs/api-reference/calls#deliver-a-tool-result

export interface StartCallRequest {
  fromNumber: string;
  toNumber: string;
  agentId?: number;
  context: string;
  idempotencyKey: string;
}

export type StartCallResult =
  | { ok: true; callId: number; replay: boolean }
  // status 0: the request never got an answer (network error).
  | { ok: false; status: number; message: string };

export type WhisperResult = "sent" | "ended" | { error: string };

// "closed": the call is no longer live, or it has no open tool request with
// this request_id (already answered, or past the tool's timeout).
export type ToolResultDelivery = "accepted" | "closed" | { error: string };

export interface ThunderPhoneApi {
  startCall(request: StartCallRequest): Promise<StartCallResult>;
  whisper(callId: number, text: string): Promise<WhisperResult>;
  deliverToolResult(callId: number, requestId: string, result: unknown): Promise<ToolResultDelivery>;
}

export class ThunderPhoneClient implements ThunderPhoneApi {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = "https://api.thunderphone.com",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async startCall(request: StartCallRequest): Promise<StartCallResult> {
    let response: Response;
    try {
      response = await this.post("/v1/call", {
        from_number: request.fromNumber,
        to_number: request.toNumber,
        ...(request.agentId !== undefined ? { agent_id: request.agentId } : {}),
        context: request.context,
        idempotency_key: request.idempotencyKey,
      });
    } catch (error) {
      return { ok: false, status: 0, message: networkError(error) };
    }
    const body = await readJson(response);
    // 201 is a new call; 200 is a replay of the same idempotency key; 202 means
    // ThunderPhone is still confirming the dial, with the same call_id.
    if (response.ok && typeof body.call_id === "number") {
      // A replay of a call that already failed carries its failure_reason.
      if (body.status === "failed") {
        const reason = typeof body.failure_reason === "string" ? body.failure_reason : "failed";
        return { ok: false, status: response.status, message: `call ${body.call_id} failed: ${reason}` };
      }
      return { ok: true, callId: body.call_id, replay: body.idempotent_replay === true };
    }
    return { ok: false, status: response.status, message: errorMessage(response.status, body) };
  }

  async whisper(callId: number, text: string): Promise<WhisperResult> {
    let response: Response;
    try {
      response = await this.post(`/v1/calls/${callId}/whisper`, { text });
    } catch (error) {
      return { error: networkError(error) };
    }
    if (response.ok) return "sent";
    // 409: the call is no longer live.
    if (response.status === 409) return "ended";
    return { error: errorMessage(response.status, await readJson(response)) };
  }

  async deliverToolResult(callId: number, requestId: string, result: unknown): Promise<ToolResultDelivery> {
    let response: Response;
    try {
      response = await this.post(`/v1/calls/${callId}/tool-results`, { request_id: requestId, result });
    } catch (error) {
      return { error: networkError(error) };
    }
    if (response.ok) return "accepted"; // 202
    if (response.status === 409) return "closed";
    return { error: errorMessage(response.status, await readJson(response)) };
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function networkError(error: unknown): string {
  return `network error: ${error instanceof Error ? error.message : String(error)}`;
}

function errorMessage(status: number, body: Record<string, unknown>): string {
  const detail = [body.code, body.detail ?? body.reason].filter((part) => typeof part === "string");
  return detail.length ? `${status} ${detail.join(": ")}` : `HTTP ${status}`;
}
