import "server-only";
import type { QueryResultRow } from "pg";
import { query } from "@/lib/db/postgres";
import { decryptSecret } from "@/lib/supabase/secret-crypto";

interface DarajaConfig extends QueryResultRow {
  environment: "sandbox" | "production";
  short_code: string;
  consumer_key_encrypted: string;
  consumer_secret_encrypted: string;
  passkey_encrypted: string;
  callback_secret_encrypted: string;
  callback_url: string;
}

interface PaymentRow extends QueryResultRow {
  id: string;
  checkout_request_id: string;
  transaction_code: string;
  status: "pending" | "paid" | "failed" | "timeout";
  amount: number;
  bill_reference: string;
}

type QueryRunner = typeof query;

export class DarajaPromptError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "DarajaPromptError";
  }
}

function baseUrl(environment: DarajaConfig["environment"]) {
  return environment === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
}

function timestamp() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function normalizePhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  if (digits.length === 9 && (digits.startsWith("7") || digits.startsWith("1"))) return `254${digits}`;
  return "";
}

function callbackUrl(
  configuredUrl: string,
  params: Record<string, string | undefined>,
) {
  const url = new URL(configuredUrl);
  Object.entries(params).forEach(([key, value]) => {
    if (value) url.searchParams.set(key, value);
  });
  return url.toString();
}

export async function startDarajaStkPrompt(input: {
  propertyId: string;
  outletId: string | null;
  orderId: string;
  billReference: string;
  amount: number;
  payerPhone: string;
  deliveryOrderId?: string;
  loadConfig?: QueryRunner;
}) {
  const phone = normalizePhone(input.payerPhone);
  if (!phone) throw new DarajaPromptError("Enter a valid Kenyan mobile number for M-Pesa.", 400);
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new DarajaPromptError("M-Pesa STK prompts require a whole-number amount in Kenyan shillings.", 400);
  }

  const run = input.loadConfig ?? query;
  const configResult = await run<DarajaConfig>(
    `SELECT environment, short_code, consumer_key_encrypted, consumer_secret_encrypted,
            passkey_encrypted, callback_secret_encrypted, callback_url
     FROM daraja_shop_configs
     WHERE property_id = $1 AND enabled = TRUE
       AND (outlet_id = $2::uuid OR outlet_id IS NULL)
     ORDER BY CASE WHEN outlet_id = $2::uuid THEN 0 ELSE 1 END
     LIMIT 1`,
    [input.propertyId, input.outletId],
  );
  const config = configResult.rows[0];
  if (!config) throw new DarajaPromptError("No enabled Daraja configuration exists for this restaurant.", 404);

  let consumerKey: string;
  let consumerSecret: string;
  let passkey: string;
  let callbackSecret: string;
  try {
    consumerKey = decryptSecret(config.consumer_key_encrypted);
    consumerSecret = decryptSecret(config.consumer_secret_encrypted);
    passkey = decryptSecret(config.passkey_encrypted);
    callbackSecret = decryptSecret(config.callback_secret_encrypted);
  } catch {
    throw new DarajaPromptError("Daraja credentials are not configured correctly.", 500);
  }

  const apiBase = baseUrl(config.environment);
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`${apiBase}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}` },
      cache: "no-store",
    });
  } catch (error) {
    console.error("Daraja OAuth request failed for an STK prompt.", error);
    throw new DarajaPromptError("Could not reach Daraja to send the M-Pesa prompt.", 502);
  }
  const tokenPayload = await tokenResponse.json().catch(() => ({})) as {
    access_token?: string;
    errorMessage?: string;
  };
  if (!tokenResponse.ok || !tokenPayload.access_token) {
    throw new DarajaPromptError(tokenPayload.errorMessage || "Daraja access token request failed.", 502);
  }

  const requestTimestamp = timestamp();
  const accountReference = input.billReference.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "ORDER";
  const stkPayload = {
    BusinessShortCode: config.short_code,
    Password: Buffer.from(`${config.short_code}${passkey}${requestTimestamp}`).toString("base64"),
    Timestamp: requestTimestamp,
    TransactionType: "CustomerPayBillOnline",
    Amount: input.amount,
    PartyA: phone,
    PartyB: config.short_code,
    PhoneNumber: phone,
    CallBackURL: callbackUrl(config.callback_url, {
      property_id: input.propertyId,
      outlet_id: input.outletId ?? undefined,
      order_id: input.orderId,
      bill_reference: input.billReference,
      delivery_order_id: input.deliveryOrderId,
      secret: callbackSecret,
    }),
    AccountReference: accountReference,
    TransactionDesc: "Home delivery order",
  };

  let stkResponse: Response;
  try {
    stkResponse = await fetch(`${apiBase}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenPayload.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(stkPayload),
      cache: "no-store",
    });
  } catch (error) {
    console.error("Daraja STK push request failed.", error);
    throw new DarajaPromptError("Could not reach Daraja to send the M-Pesa prompt.", 502);
  }
  const stkResult = await stkResponse.json().catch(() => ({})) as {
    CheckoutRequestID?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
    errorMessage?: string;
  };
  if (!stkResponse.ok || stkResult.ResponseCode !== "0" || !stkResult.CheckoutRequestID) {
    throw new DarajaPromptError(
      stkResult.errorMessage || stkResult.ResponseDescription || "M-Pesa prompt could not be sent.",
      502,
    );
  }

  const idempotencyKey = `daraja-prompt:${input.propertyId}:${stkResult.CheckoutRequestID}`;
  try {
    const saved = await query<PaymentRow>(
      `INSERT INTO daraja_payments (
         property_id, outlet_id, order_id, bill_reference, amount, transaction_code,
         checkout_request_id, payer_phone, status, callback_payload, idempotency_key,
         applied_at, updated_at, delivery_order_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 'pending', $8::jsonb, $9, NULL, NOW(), $10)
       ON CONFLICT (property_id, checkout_request_id) WHERE checkout_request_id IS NOT NULL
       DO UPDATE SET
         order_id = EXCLUDED.order_id,
         bill_reference = EXCLUDED.bill_reference,
         amount = EXCLUDED.amount,
         payer_phone = EXCLUDED.payer_phone,
         callback_payload = EXCLUDED.callback_payload,
         delivery_order_id = COALESCE(EXCLUDED.delivery_order_id, daraja_payments.delivery_order_id),
         updated_at = NOW()
       RETURNING id, checkout_request_id, transaction_code, status,
         amount::float8 AS amount, bill_reference`,
      [
        input.propertyId,
        input.outletId,
        input.orderId,
        input.billReference,
        input.amount,
        stkResult.CheckoutRequestID,
        phone,
        stkResult,
        idempotencyKey,
        input.deliveryOrderId ?? null,
      ],
    );
    if (!saved.rows[0]) throw new Error("Daraja prompt did not return a saved payment.");
    return {
      payment: saved.rows[0],
      payerPhoneSuffix: phone.slice(-4),
    };
  } catch (error) {
    console.error("Daraja prompt was sent but its payment record could not be saved.", error);
    throw new DarajaPromptError("The prompt was sent, but the pending payment could not be stored.", 500);
  }
}
