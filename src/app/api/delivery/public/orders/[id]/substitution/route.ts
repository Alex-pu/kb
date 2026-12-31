import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { databaseReady, getPool } from "@/lib/db/postgres";
import { trackingTokenMatches } from "@/lib/delivery/tracking-token";

export const runtime = "nodejs";

interface SubstitutionBody {
  tracking_token?: unknown;
  line_id?: unknown;
  decision?: unknown;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "Order updates are temporarily unavailable." }, { status: 503 });
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ success: false, message: "Order not found." }, { status: 404 });
  }

  let body: SubstitutionBody;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Invalid body.");
    body = parsed as SubstitutionBody;
  } catch {
    return NextResponse.json({ success: false, message: "Request body must be valid JSON." }, { status: 400 });
  }
  const token = typeof body.tracking_token === "string" ? body.tracking_token : "";
  const lineId = typeof body.line_id === "string" ? body.line_id : "";
  const decision = body.decision;
  if (!/^[a-zA-Z0-9_-]{32,64}$/.test(token) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(lineId) ||
      (decision !== "accept" && decision !== "decline")) {
    return NextResponse.json({ success: false, message: "A valid tracking token, order item, and decision are required." }, { status: 400 });
  }

  const pool = getPool();
  if (!pool) return NextResponse.json({ success: false, message: "Order updates are temporarily unavailable." }, { status: 503 });
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    const selected = await client.query<{
      id: string;
      property_id: string;
      outlet_id: string;
      order_number: string;
      tracking_token_hash: string;
      status: string;
    }>(
      `SELECT id, property_id, outlet_id, order_number, tracking_token_hash, status
       FROM delivery_orders WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const order = selected.rows[0];
    if (!order || !trackingTokenMatches(token, order.tracking_token_hash)) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "Order not found." }, { status: 404 });
    }
    if (order.status !== "awaiting_substitution") {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "This order has no substitution awaiting your response." }, { status: 409 });
    }

    const lineResult = await client.query<{
      id: string;
      item_name: string;
      item_id: string | null;
      unit_price: string;
      offered_item_id: string | null;
      offered_item_name: string | null;
      offered_unit_price: string | null;
      line_status: string;
      substitution_response: string | null;
    }>(
      `SELECT id, item_name, item_id, unit_price, offered_item_id, offered_item_name,
              offered_unit_price, line_status, substitution_response
       FROM delivery_order_lines WHERE id = $1 AND order_id = $2 FOR UPDATE`,
      [lineId, id],
    );
    const line = lineResult.rows[0];
    if (!line || line.line_status !== "substitution_offered" || line.substitution_response !== "pending" ||
        !line.offered_item_name || line.offered_unit_price === null) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "That substitution is no longer available." }, { status: 409 });
    }

    if (decision === "accept") {
      await client.query(
        `UPDATE delivery_order_lines
         SET item_id = offered_item_id, item_name = offered_item_name,
             unit_price = offered_unit_price, line_status = 'substituted',
             substitution_response = 'accepted', updated_at = NOW()
         WHERE id = $1`,
        [lineId],
      );
    } else {
      await client.query(
        `UPDATE delivery_order_lines
         SET line_status = 'unavailable', substitution_response = 'declined', updated_at = NOW()
         WHERE id = $1`,
        [lineId],
      );
    }

    const outstanding = await client.query<{ id: string }>(
      `SELECT id FROM delivery_order_lines
       WHERE order_id = $1 AND line_status IN ('unavailable', 'substitution_offered')
       LIMIT 1`,
      [id],
    );
    const nextOrderStatus = decision === "decline" || outstanding.rows[0]
      ? "awaiting_substitution"
      : "pending_review";
    await client.query(
      `UPDATE delivery_orders SET status = $2, updated_at = NOW() WHERE id = $1`,
      [id, nextOrderStatus],
    );
    const message = decision === "accept"
      ? `You accepted ${line.offered_item_name}. The restaurant will continue reviewing your order.`
      : "You declined the suggested item. The restaurant will call you to confirm the next step.";
    await client.query(
      `INSERT INTO delivery_order_events
         (property_id, outlet_id, order_id, actor_type, event_type, customer_message, event_data)
       VALUES ($1, $2, $3, 'customer', $4, $5, $6::jsonb)`,
      [
        order.property_id,
        order.outlet_id,
        id,
        decision === "accept" ? "substitution_accepted" : "substitution_declined",
        message,
        JSON.stringify({
          line_id: lineId,
          original_item_name: line.item_name,
          offered_item_name: line.offered_item_name,
          charged_amount_unchanged: true,
        }),
      ],
    );
    await client.query("COMMIT");
    return NextResponse.json({ success: true, order_status: nextOrderStatus, message });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Failed to apply a delivery substitution response.", error);
    return NextResponse.json({ success: false, message: "Your substitution response could not be saved." }, { status: 500 });
  } finally {
    client.release();
  }
}
