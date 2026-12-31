import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function createTrackingToken() {
  return randomBytes(32).toString("base64url");
}

export function hashTrackingToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function trackingTokenMatches(token: string, storedHash: string) {
  if (!token || !/^[0-9a-f]{64}$/i.test(storedHash)) return false;
  const candidate = Buffer.from(hashTrackingToken(token), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}
