import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { databaseReady, getPool } from "@/lib/db/postgres";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BATCH_SIZE = 20;
const MAX_ATTEMPTS = 5;

interface OutboxMessage extends QueryResultRow {
  id: string;
  recipient_phone: string;
  message: string;
  attempt_count: number;
}

interface TextSmsResponse {
  responses?: Array<{
    "respose-code"?: number | string;
    "response-code"?: number | string;
    "response-description"?: string;
    messageid?: number | string;
  }>;
}

function isAuthorized(request: Request) {
  const expected = process.env.DELIVERY_SMS_CRON_SECRET || "";
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length > 0 &&
    expectedBytes.length === suppliedBytes.length &&
    timingSafeEqual(expectedBytes, suppliedBytes);
}

async function dispatchMessage(message: OutboxMessage) {
  const apiKey = process.env.TEXTSMS_API_KEY;
  const partnerId = process.env.TEXTSMS_PARTNER_ID;
  const shortcode = process.env.TEXTSMS_SHORTCODE;
  if (!apiKey || !partnerId || !shortcode) {
    return { success: false as const, error: "TextSMS credentials are not configured." };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch("https://sms.textsms.co.ke/api/services/sendsms/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        apikey: apiKey,
        partnerID: partnerId,
        message: message.message,
        shortcode,
        mobile: message.recipient_phone,
        pass_type: "plain",
      }),
      signal: controller.signal,
      cache: "no-store",
    });
    const result = await response.json() as TextSmsResponse;
    const providerResult = result.responses?.[0];
    const providerCode = providerResult?.["respose-code"] ?? providerResult?.["response-code"];
    if (!response.ok || String(providerCode) !== "200") {
      return {
        success: false as const,
        error: providerResult?.["response-description"] || `TextSMS returned HTTP ${response.status}.`,
      };
    }
    return {
      success: true as const,
      reference: providerResult?.messageid === undefined ? null : String(providerResult.messageid),
    };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error && error.name === "AbortError"
        ? "TextSMS request timed out."
        : "TextSMS could not be reached or returned invalid JSON.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function POST(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ success: false, message: "Unauthorized." }, { status: 401 });
  }
  if (!databaseReady()) {
    return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  }
  if (!process.env.TEXTSMS_API_KEY || !process.env.TEXTSMS_PARTNER_ID || !process.env.TEXTSMS_SHORTCODE) {
    return NextResponse.json({ success: false, message: "TextSMS credentials are not configured." }, { status: 503 });
  }

  const pool = getPool();
  if (!pool) return NextResponse.json({ success: false, message: "Database connection is unavailable." }, { status: 503 });

  let messages: OutboxMessage[];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query<OutboxMessage>(
      `WITH candidates AS (
         SELECT id
         FROM delivery_sms_outbox
         WHERE attempt_count < $1
           AND (
             status = 'pending'
             OR (status = 'failed' AND updated_at <= NOW() - CASE
               WHEN attempt_count >= 4 THEN INTERVAL '60 minutes'
               WHEN attempt_count = 3 THEN INTERVAL '30 minutes'
               WHEN attempt_count = 2 THEN INTERVAL '10 minutes'
               ELSE INTERVAL '1 minute'
             END)
             OR (status = 'sending' AND updated_at < NOW() - INTERVAL '5 minutes')
           )
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE delivery_sms_outbox outbox
       SET status = 'sending', attempt_count = outbox.attempt_count + 1, updated_at = NOW()
       FROM candidates
       WHERE outbox.id = candidates.id
       RETURNING outbox.id, outbox.recipient_phone, outbox.message, outbox.attempt_count`,
      [MAX_ATTEMPTS, BATCH_SIZE],
    );
    messages = claimed.rows;
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Could not claim delivery SMS messages.", error);
    return NextResponse.json({ success: false, message: "SMS messages could not be claimed." }, { status: 500 });
  } finally {
    client.release();
  }

  let sent = 0;
  let failed = 0;
  for (const message of messages) {
    const result = await dispatchMessage(message);
    if (result.success) {
      await pool.query(
        `UPDATE delivery_sms_outbox
         SET status = 'sent', provider_reference = $2, last_error = NULL,
             sent_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'sending'`,
        [message.id, result.reference],
      );
      sent += 1;
    } else {
      await pool.query(
        `UPDATE delivery_sms_outbox
         SET status = 'failed', last_error = LEFT($2, 500), updated_at = NOW()
         WHERE id = $1 AND status = 'sending'`,
        [message.id, result.error],
      );
      failed += 1;
    }
  }

  return NextResponse.json({
    success: true,
    processed: messages.length,
    sent,
    failed,
    message: messages.length === 0 ? "No SMS messages are ready to send." : "SMS dispatch batch completed.",
  }, { headers: { "Cache-Control": "no-store" } });
}
