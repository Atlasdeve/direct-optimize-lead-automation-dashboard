import { createPublicKey, verify } from "node:crypto";

let cachedPublicKey: { apiKey: string; value: string; expiresAt: number } | undefined;

export async function getTelnyxWebhookPublicKey() {
  const configured = process.env.TELNYX_PUBLIC_KEY?.trim();
  if (configured) return configured;

  const apiKey = process.env.TELNYX_API_KEY;
  if (!apiKey) throw new Error("Telnyx webhook verification is not configured.");
  if (cachedPublicKey?.apiKey === apiKey && cachedPublicKey.expiresAt > Date.now()) return cachedPublicKey.value;

  const response = await fetch("https://api.telnyx.com/v2/public_key", {
    headers: { Authorization: `Bearer ${apiKey}` },
    cache: "no-store",
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error("Unable to retrieve the Telnyx webhook verification key.");
  const payload = await response.json();
  const value = payload?.data?.public;
  if (typeof value !== "string" || Buffer.from(value, "base64").length !== 32) {
    throw new Error("Invalid Telnyx webhook verification key.");
  }
  cachedPublicKey = { apiKey, value, expiresAt: Date.now() + 5 * 60 * 1000 };
  return value;
}

export function verifyTelnyxWebhook(rawBody: string, signature: string | null, timestamp: string | null, publicKey: string, now = Date.now()) {
  if (!signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  try {
    const rawKey = Buffer.from(publicKey, "base64");
    const signatureBytes = Buffer.from(signature, "base64");
    if (rawKey.length !== 32 || signatureBytes.length !== 64) return false;
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawKey]),
      format: "der",
      type: "spki"
    });
    return verify(null, Buffer.from(`${timestamp}|${rawBody}`), key, signatureBytes);
  } catch {
    return false;
  }
}
