import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { databaseReady, query } from "@/lib/db/postgres";
import { DarajaPromptError, startDarajaStkPrompt } from "@/lib/daraja/stk-prompt";
import { trackingTokenMatches } from "@/lib/delivery/tracking-token";

export const runtime = "nodejs";

interface PaymentOrder extends QueryResultRow {
  id: string;
  property_id: string;
  outlet_id: string;
  order_number: string;
  tracking_token_hash: string;
  customer_phone: string;
  total: string;
  status: string;
  payment_status: string;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "M-Pesa checkout is temporarily unavailable." }, { status: 503 });
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ success: false, message: "Order not found." }, { status: 404 });
  }

  let token: string;
  try {
    const body: unknown = await request.json();
    token = typeof body === "object" && body !== null && "tracking_token" in body &&
      typeof body.tracking_token === "string" ? body.tracking_token : "";
  } catch {
    return NextResponse.json({ success: false, message: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_-]{32,64}$/.test(token)) {
    return NextResponse.json({ success: false, message: "Order tracking access is invalid." }, { status: 401 });
  }

  try {
    const orderResult = await query<PaymentOrder>(
      `SELECT id, property_id, outlet_id, order_number, tracking_token_hash,
              customer_phone, total, status, payment_status
       FROM delivery_orders WHERE id = $1`,
      [id],
    );
    const order = orderResult.rows[0];
    if (!order || !trackingTokenMatches(token, order.tracking_token_hash)) {
      return NextResponse.json({ success: false, message: "Order not found." }, { status: 404 });
    }
    if (order.payment_status === "paid") {
      return NextResponse.json({ success: true, already_paid: true, message: "Payment is confirmed." });
    }
    if (order.status !== "awaiting_payment" || order.payment_status === "exception") {
      return NextResponse.json({ success: false, message: "This order is not ready for payment." }, { status: 409 });
    }

    const recentPrompt = await query<{
      checkout_request_id: string;
      transaction_code: string;
      status: "pending" | "paid" | "failed" | "timeout";
      created_at: Date;
    }>(
      `SELECT checkout_request_id, transaction_code, status, created_at
       FROM daraja_payments
       WHERE delivery_order_id = $1 AND status = 'pending'
         AND created_at > NOW() - INTERVAL '5 minutes'
       ORDER BY created_at DESC LIMIT 1`,
      [id],
    );
    if (recentPrompt.rows[0]) {
      return NextResponse.json({
        success: true,
        message: "The M-Pesa prompt is still awaiting a response. Check your phone and complete it.",
        payment: {
          checkout_request_id: recentPrompt.rows[0].checkout_request_id,
          transaction_code: recentPrompt.rows[0].transaction_code,
          status: recentPrompt.rows[0].status,
        },
      }, { headers: { "Cache-Control": "no-store" } });
    }

    const total = Number(order.total);
    if (!Number.isInteger(total) || total <= 0) {
      return NextResponse.json({ success: false, message: "The order total is not valid for M-Pesa checkout." }, { status: 409 });
    }

    const result = await startDarajaStkPrompt({
      propertyId: order.property_id,
      outletId: order.outlet_id,
      orderId: `delivery:${order.id}`,
      deliveryOrderId: order.id,
      billReference: order.order_number,
      amount: total,
      payerPhone: order.customer_phone,
    });

    return NextResponse.json({
      success: true,
      message: `M-Pesa prompt sent to phone ending ${result.payerPhoneSuffix}. Approve it to submit your paid order.`,
      payment: result.payment,
    }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DarajaPromptError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    }
    console.error("Failed to start delivery M-Pesa checkout.", error);
    return NextResponse.json({ success: false, message: "The M-Pesa prompt could not be started." }, { status: 500 });
  }
}
