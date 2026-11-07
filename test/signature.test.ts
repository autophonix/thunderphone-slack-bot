import { describe, expect, it } from "vitest";
import { verifySignatureV2 } from "../src/signature.js";

// The worked example from https://thunderphone.com/docs/guides/verify-webhook-signatures
const SECRET = "whsec_example_4c1f2a9b";
const T = 1767225600;
const POST_SIG = "03a89bec521f78d55727237ca4713bb0b8dcdf2e09e450865b5b5637b80c1c4e";
const GET_SIG = "3ce214cb0b8f2bf39b1d19d4e7265df9dbaff5a5f838d3cc6c753a8f7a4ad280";
const BODY = Buffer.from('{"customer_id":"cust_123"}');

describe("verifySignatureV2", () => {
  it("accepts the documented POST example", () => {
    expect(verifySignatureV2(`t=${T},v1=${POST_SIG}`, SECRET, "POST", "/tools/lookup?region=us", BODY, T)).toBe(true);
  });

  it("accepts the documented GET example with an empty body", () => {
    const ok = verifySignatureV2(
      `t=${T},v1=${GET_SIG}`,
      SECRET,
      "GET",
      "/tools/lookup?customer_id=cust_123",
      Buffer.alloc(0),
      T,
    );
    expect(ok).toBe(true);
  });

  it("accepts when any v1 matches and ignores unknown keys", () => {
    const header = `t=${T},v0=zzz,v1=${"0".repeat(64)},v1=${POST_SIG}`;
    expect(verifySignatureV2(header, SECRET, "POST", "/tools/lookup?region=us", BODY, T)).toBe(true);
  });

  it("rejects a wrong secret, path, method or body", () => {
    const header = `t=${T},v1=${POST_SIG}`;
    expect(verifySignatureV2(header, "other", "POST", "/tools/lookup?region=us", BODY, T)).toBe(false);
    expect(verifySignatureV2(header, SECRET, "POST", "/tools/lookup", BODY, T)).toBe(false);
    expect(verifySignatureV2(header, SECRET, "PUT", "/tools/lookup?region=us", BODY, T)).toBe(false);
    expect(verifySignatureV2(header, SECRET, "POST", "/tools/lookup?region=us", Buffer.from("{}"), T)).toBe(false);
  });

  it("rejects requests more than five minutes old or ahead", () => {
    const header = `t=${T},v1=${POST_SIG}`;
    const path = "/tools/lookup?region=us";
    expect(verifySignatureV2(header, SECRET, "POST", path, BODY, T + 300)).toBe(true);
    expect(verifySignatureV2(header, SECRET, "POST", path, BODY, T + 301)).toBe(false);
    expect(verifySignatureV2(header, SECRET, "POST", path, BODY, T - 301)).toBe(false);
  });

  it("rejects a missing or malformed header", () => {
    const path = "/tools/lookup?region=us";
    expect(verifySignatureV2(undefined, SECRET, "POST", path, BODY, T)).toBe(false);
    expect(verifySignatureV2(`v1=${POST_SIG}`, SECRET, "POST", path, BODY, T)).toBe(false);
    expect(verifySignatureV2(`t=abc,v1=${POST_SIG}`, SECRET, "POST", path, BODY, T)).toBe(false);
    expect(verifySignatureV2(`t=${T}`, SECRET, "POST", path, BODY, T)).toBe(false);
  });
});
