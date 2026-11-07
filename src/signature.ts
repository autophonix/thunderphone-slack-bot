// Verifies X-ThunderPhone-Signature-V2, following
// https://thunderphone.com/docs/guides/verify-webhook-signatures
//
// The header looks like `t=1767225600,v1=<hex>`. The signed string is
// `<t>\n<METHOD>\n<path and query>\n<raw body>`, HMAC-SHA256 with your secret.
import crypto from "node:crypto";

const TOLERANCE_SECONDS = 300;

export interface SignedRequest {
  method: string;
  // The path and query exactly as received, e.g. req.originalUrl in Express.
  path: string;
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
}

export function verifySignatureV2(
  header: string | undefined,
  secret: string,
  method: string,
  path: string,
  body: Buffer,
  nowSeconds: number = Date.now() / 1000,
): boolean {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const item of (header ?? "").split(",")) {
    const [key, value = ""] = item.trim().split("=", 2);
    if (key === "t" && /^\d{1,15}$/.test(value)) timestamp = Number(value);
    else if (key === "v1") signatures.push(value);
  }
  if (timestamp === undefined) return false;
  if (Math.abs(nowSeconds - timestamp) > TOLERANCE_SECONDS) return false;

  const expected = Buffer.from(
    crypto
      .createHmac("sha256", secret)
      .update(`${timestamp}\n${method.toUpperCase()}\n${path}\n`)
      .update(body)
      .digest("hex"),
  );
  // Accept the request if any v1 matches; more may be sent during a key change.
  return signatures.some((signature) => {
    const candidate = Buffer.from(signature);
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  });
}

export function verifyRequest(req: SignedRequest, secret: string, nowSeconds?: number): boolean {
  return verifySignatureV2(
    req.headers["x-thunderphone-signature-v2"],
    secret,
    req.method,
    req.path,
    req.rawBody,
    nowSeconds,
  );
}
