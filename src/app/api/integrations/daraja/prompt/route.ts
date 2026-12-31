import { NextResponse } from "next/server";
import { assertOutletAccess, getAuthContext, hasPermission } from "@/lib/auth/require-session";
import { databaseReady, localApiAuthorized, query, withUserContext } from "@/lib/db/postgres";
import { DarajaPromptError, startDarajaStkPrompt } from "@/lib/daraja/stk-prompt";

export const runtime = "nodejs";

interface PromptBody {
  property_id?: string;
  outlet_id?: string;
  order_id?: string;
  bill_reference?: string;
  amount?: number;
  payer_phone?: string;
}

function callbackResult(callbackPayload: unknown): { code: number | null; description: string | null } {
  if (typeof callbackPayload !== "object" || callbackPayload === null) return { code: null, description: null };
  const body = "Body" in callbackPayload ? callbackPayload.Body : undefined;
  if (typeof body !== "object" || body === null || !("stkCallback" in body)) return { code: null, description: null };
  const callback = body.stkCallback;
  if (typeof callback !== "object" || callback === null) return { code: null, description: null };
  const code = "ResultCode" in callback && Number.isFinite(Number(callback.ResultCode))
    ? Number(callback.ResultCode)
    : null;
  const description = "ResultDesc" in callback && typeof callback.ResultDesc === "string"
    ? callback.ResultDesc.slice(0, 300)
    : null;
  return { code, description };
}

export async function GET(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });

  const params = new URL(request.url).searchParams;
  const outletId = params.get("outlet_id");
  const checkoutRequestId = params.get("checkout_request_id");
  if (!outletId || !checkoutRequestId) {
    return NextResponse.json({ success: false, message: "outlet_id and checkout_request_id are required." }, { status: 400 });
  }
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope) return NextResponse.json({ success: false, message: "You are not assigned to this outlet." }, { status: 403 });
  if (!hasPermission(auth.bundle, scope.propertyId, "restaurant:write")) {
    return NextResponse.json({ success: false, message: "You do not have permission to view this payment status." }, { status: 403 });
  }

  const result = await withUserContext(auth.userId, (run) => run<{
    id: string;
    bill_reference: string | null;
    amount: number;
    transaction_code: string;
    checkout_request_id: string;
    payer_phone_suffix: string;
    status: "pending" | "paid" | "failed" | "timeout";
    callback_payload: unknown;
    applied_at: Date | null;
    updated_at: Date;
  }>(
    `SELECT payment.id, payment.bill_reference, payment.amount::float8 AS amount,
            payment.transaction_code, payment.checkout_request_id,
            RIGHT(payment.payer_phone, 4) AS payer_phone_suffix,
            payment.status, payment.callback_payload, payment.applied_at, payment.updated_at
     FROM daraja_payments payment
     WHERE payment.property_id = $1 AND payment.outlet_id = $2
       AND payment.checkout_request_id = $3
       AND EXISTS (
         SELECT 1 FROM restaurant_checks check_record
         WHERE check_record.property_id = payment.property_id
           AND check_record.outlet_id = payment.outlet_id
           AND check_record.bill_number = payment.bill_reference
           AND (check_record.waiter_id = $4 OR $5)
       )`,
    [scope.propertyId, outletId, checkoutRequestId, auth.userId,
      hasPermission(auth.bundle, scope.propertyId, "restaurant:settle")],
  ));
  const payment = result.rows[0];
  if (!payment) return NextResponse.json({ success: false, message: "Payment request was not found for a bill you can access." }, { status: 404 });

  const callback = callbackResult(payment.callback_payload);
  return NextResponse.json({
    success: true,
    payment: {
      id: payment.id,
      bill_reference: payment.bill_reference,
      amount: payment.amount,
      transaction_code: payment.transaction_code,
      checkout_request_id: payment.checkout_request_id,
      payer_phone_suffix: payment.payer_phone_suffix,
      status: payment.status,
      callback_result_code: callback.code,
      callback_result_description: callback.description,
      cleared: Boolean(payment.applied_at),
      applied_at: payment.applied_at,
      updated_at: payment.updated_at,
    },
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const localAuthorized = localApiAuthorized(request);
  const auth = localAuthorized ? null : await getAuthContext();
  if (!localAuthorized && !auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });

  let body: PromptBody;
  try {
    body = await request.json() as PromptBody;
  } catch {
    return NextResponse.json({ success: false, message: "Prompt body must be valid JSON." }, { status: 400 });
  }

  const propertyId = typeof body.property_id === "string" ? body.property_id : "";
  const outletId = typeof body.outlet_id === "string" ? body.outlet_id : "";
  const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
  const billReference = typeof body.bill_reference === "string" ? body.bill_reference.trim() : "";
  const payerPhone = typeof body.payer_phone === "string" ? body.payer_phone.trim() : "";
  const amount = Number(body.amount || 0);
  if (!propertyId || !orderId || !billReference || !payerPhone || amount <= 0) {
    return NextResponse.json({ success: false, message: "property_id, order_id, bill_reference, amount, and a valid payer_phone are required." }, { status: 400 });
  }
  if (!Number.isInteger(amount)) {
    return NextResponse.json({ success: false, message: "M-Pesa STK prompts require a whole-number amount in Kenyan shillings." }, { status: 400 });
  }
  if (!localAuthorized && auth) {
    const scope = assertOutletAccess(auth.bundle, outletId);
    if (!scope || scope.propertyId !== propertyId) {
      return NextResponse.json({ success: false, message: "You are not assigned to this restaurant outlet." }, { status: 403 });
    }
    if (!hasPermission(auth.bundle, scope.propertyId, "restaurant:write")) {
      return NextResponse.json({ success: false, message: "Only the assigned waiter can request a bill payment prompt." }, { status: 403 });
    }
    if (!/^[0-9]{6}$/.test(billReference) || orderId !== billReference) {
      return NextResponse.json({ success: false, message: "Prompt must use the unique bill number as its account reference." }, { status: 400 });
    }
    const check = await withUserContext(auth.userId, async (run) => run<{ total: string }>(
      `SELECT rc.total FROM restaurant_checks rc
       WHERE rc.property_id = $1 AND rc.outlet_id = $2 AND rc.bill_number = $3
         AND rc.waiter_id = $4 AND rc.status = 'open'
         AND NOT EXISTS (
           SELECT 1 FROM restaurant_room_charge_requests charge
           WHERE charge.check_id = rc.id AND charge.status = 'pending'
         )
         AND NOT EXISTS (
           SELECT 1 FROM daraja_payments payment
           WHERE payment.property_id = rc.property_id AND payment.outlet_id = rc.outlet_id
             AND payment.bill_reference = $5 AND payment.status = 'pending'
             AND payment.created_at > NOW() - INTERVAL '5 minutes'
         )
       FOR UPDATE`,
      [scope.propertyId, outletId, billReference, auth.userId, billReference],
    ));
    if (!check.rows[0] || Math.abs(Number(check.rows[0].total) - amount) > 0.009) {
      return NextResponse.json({ success: false, message: "The open bill could not be verified or its total has changed." }, { status: 409 });
    }
  }

  try {
    const loadConfig: typeof query = auth
      ? (text, values = []) => withUserContext(auth.userId, (run) => run(text, values))
      : query;
    const result = await startDarajaStkPrompt({
      propertyId,
      outletId: outletId || null,
      orderId,
      billReference,
      amount,
      payerPhone,
      loadConfig,
    });
    return NextResponse.json({
      success: true,
      message: `M-Pesa prompt sent to phone ending ${result.payerPhoneSuffix}. Waiting for the customer to approve it.`,
      payment: {
        ...result.payment,
        payer_phone_suffix: result.payerPhoneSuffix,
        callback_result_code: null,
        callback_result_description: null,
        cleared: false,
        applied_at: null,
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DarajaPromptError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    }
    console.error("Failed to process an M-Pesa prompt.", error);
    return NextResponse.json({ success: false, message: "The M-Pesa prompt could not be processed." }, { status: 500 });
  }
}
