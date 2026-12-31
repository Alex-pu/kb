import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { assertOutletAccess, getAuthContext, hasPermission } from "@/lib/auth/require-session";
import { databaseReady, withUserContext } from "@/lib/db/postgres";
import type { DeliveryOrder, DeliveryOrderLine } from "@/lib/types/database";

export const runtime = "nodejs";

interface DeliveryOrderRow extends QueryResultRow {
  id: string;
  property_id: string;
  outlet_id: string;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  delivery_address: string;
  apartment_or_landmark: string | null;
  dropoff_latitude: string;
  dropoff_longitude: string;
  delivery_distance_km: string;
  subtotal: string;
  delivery_fee: string;
  total: string;
  status: DeliveryOrder["status"];
  payment_status: DeliveryOrder["payment_status"];
  payment_transaction_code: string | null;
  prep_estimate_minutes: number | null;
  estimated_ready_at: Date | null;
  assigned_rider_id: string | null;
  assigned_rider_name: string | null;
  created_at: Date;
  updated_at: Date;
  lines: DeliveryOrderLine[];
}

interface ManagementBody {
  outlet_id?: unknown;
  order_id?: unknown;
  action?: unknown;
  prep_estimate_minutes?: unknown;
  reason?: unknown;
  line_id?: unknown;
  offered_item_id?: unknown;
  rider_id?: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function orderDto(row: DeliveryOrderRow): DeliveryOrder {
  return {
    id: row.id,
    property_id: row.property_id,
    outlet_id: row.outlet_id,
    order_number: row.order_number,
    customer_name: row.customer_name,
    customer_phone: row.customer_phone,
    delivery_address: row.delivery_address,
    apartment_or_landmark: row.apartment_or_landmark,
    dropoff_latitude: Number(row.dropoff_latitude),
    dropoff_longitude: Number(row.dropoff_longitude),
    delivery_distance_km: Number(row.delivery_distance_km),
    subtotal: Number(row.subtotal),
    delivery_fee: Number(row.delivery_fee),
    total: Number(row.total),
    status: row.status,
    payment_status: row.payment_status,
    payment_transaction_code: row.payment_transaction_code,
    prep_estimate_minutes: row.prep_estimate_minutes,
    estimated_ready_at: row.estimated_ready_at?.toISOString() ?? null,
    assigned_rider_id: row.assigned_rider_id,
    assigned_rider_name: row.assigned_rider_name,
    lines: row.lines ?? [],
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

async function readBody(request: Request): Promise<ManagementBody | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? body as ManagementBody
      : null;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });

  const params = new URL(request.url).searchParams;
  const outletId = params.get("outlet_id") || "";
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope) return NextResponse.json({ success: false, message: "You are not assigned to this outlet." }, { status: 403 });
  if (!hasPermission(auth.bundle, scope.propertyId, "delivery:manage")) {
    return NextResponse.json({ success: false, message: "You do not have permission to manage delivery orders." }, { status: 403 });
  }

  try {
    const includeClosed = params.get("include_closed") === "true";
    const rows = await withUserContext(auth.userId, (run) => run<DeliveryOrderRow>(
      `SELECT d.id, d.property_id, d.outlet_id, d.order_number, d.customer_name, d.customer_phone,
              d.delivery_address, d.apartment_or_landmark, d.dropoff_latitude, d.dropoff_longitude,
              d.delivery_distance_km, d.subtotal, d.delivery_fee, d.total, d.status, d.payment_status,
              d.payment_transaction_code, d.prep_estimate_minutes, d.estimated_ready_at,
              d.assigned_rider_id, rider.full_name AS assigned_rider_name, d.created_at, d.updated_at,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'id', line.id,
                    'original_item_id', line.original_item_id,
                    'original_item_name', line.original_item_name,
                    'original_unit_price', line.original_unit_price,
                    'item_id', line.item_id,
                    'item_name', line.item_name,
                    'unit_price', line.unit_price,
                    'quantity', line.quantity,
                    'prep_station', line.prep_station,
                    'instructions', line.instructions,
                    'line_status', line.line_status,
                    'offered_item_id', line.offered_item_id,
                    'offered_item_name', line.offered_item_name,
                    'offered_unit_price', line.offered_unit_price,
                    'substitution_response', line.substitution_response
                  ) ORDER BY line.created_at
                ) FILTER (WHERE line.id IS NOT NULL),
                '[]'::jsonb
              ) AS lines
       FROM delivery_orders d
       LEFT JOIN users rider ON rider.id = d.assigned_rider_id
       LEFT JOIN delivery_order_lines line ON line.order_id = d.id
       WHERE d.outlet_id = $1
         AND d.payment_status = 'paid'
         AND ($2::boolean OR d.status NOT IN ('delivered', 'declined'))
       GROUP BY d.id, rider.full_name
       ORDER BY CASE d.status
         WHEN 'pending_review' THEN 0
         WHEN 'awaiting_substitution' THEN 1
         WHEN 'accepted' THEN 2
         WHEN 'preparing' THEN 3
         WHEN 'ready_for_pickup' THEN 4
         WHEN 'picked_up' THEN 5
         WHEN 'arrived' THEN 6
         ELSE 7 END,
         d.created_at DESC
       LIMIT 100`,
      [outletId, includeClosed],
    ));
    return NextResponse.json({
      success: true,
      orders: rows.rows.map(orderDto),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to load delivery orders.", error);
    return NextResponse.json({ success: false, message: "Delivery orders could not be loaded." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  const body = await readBody(request);
  if (!body) return NextResponse.json({ success: false, message: "Request body must be a JSON object." }, { status: 400 });

  const outletId = typeof body.outlet_id === "string" ? body.outlet_id : "";
  const orderId = typeof body.order_id === "string" ? body.order_id : "";
  const action = body.action;
  if (!UUID_PATTERN.test(outletId) || !UUID_PATTERN.test(orderId) ||
      !["accept", "decline", "offer_substitution", "assign_rider"].includes(String(action))) {
    return NextResponse.json({ success: false, message: "A valid outlet, order, and delivery action are required." }, { status: 400 });
  }

  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope) return NextResponse.json({ success: false, message: "You are not assigned to this outlet." }, { status: 403 });
  if (!hasPermission(auth.bundle, scope.propertyId, "delivery:manage")) {
    return NextResponse.json({ success: false, message: "You do not have permission to manage delivery orders." }, { status: 403 });
  }

  const prepMinutes = body.prep_estimate_minutes === undefined ? null : Number(body.prep_estimate_minutes);
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  const lineId = typeof body.line_id === "string" ? body.line_id : "";
  const offeredItemId = typeof body.offered_item_id === "string" ? body.offered_item_id : "";
  const riderId = typeof body.rider_id === "string" ? body.rider_id : "";
  if ((action === "accept" && (prepMinutes === null || !Number.isInteger(prepMinutes) || prepMinutes < 1 || prepMinutes > 360)) ||
      (action === "decline" && (!reason || reason.length > 500)) ||
      (action === "offer_substitution" && (!UUID_PATTERN.test(lineId) || !UUID_PATTERN.test(offeredItemId))) ||
      (action === "assign_rider" && !UUID_PATTERN.test(riderId))) {
    return NextResponse.json({ success: false, message: "The details for this delivery action are invalid." }, { status: 400 });
  }

  try {
    const result = await withUserContext(auth.userId, async (run) => {
      const selected = await run<{
        id: string;
        property_id: string;
        outlet_id: string;
        company_id: string;
        order_number: string;
        customer_name: string;
        status: string;
        payment_status: string;
      }>(
        `SELECT d.id, d.property_id, d.outlet_id, p.company_id, d.order_number,
                d.customer_name, d.status, d.payment_status
         FROM delivery_orders d
         JOIN properties p ON p.id = d.property_id
         WHERE d.id = $1 AND d.outlet_id = $2
         FOR UPDATE OF d`,
        [orderId, outletId],
      );
      const order = selected.rows[0];
      if (!order) return { outcome: "not_found" as const };

      let eventType = "";
      let customerMessage: string | null = null;
      let eventData: Record<string, unknown> = {};

      if (action === "accept") {
        if (order.status !== "pending_review" || order.payment_status !== "paid") {
          return { outcome: "invalid_state" as const, status: order.status };
        }
        const orderLines = await run<{
          id: string;
          item_id: string | null;
          item_name: string;
          unit_price: string;
          quantity: string;
          prep_station: "kitchen" | "bar";
          instructions: string | null;
          line_status: string;
        }>(
          `SELECT id, item_id, item_name, unit_price, quantity, prep_station, instructions, line_status
           FROM delivery_order_lines
           WHERE order_id = $1 AND line_status IN ('active', 'substituted')
           ORDER BY created_at`,
          [orderId],
        );
        if (orderLines.rows.length === 0) return { outcome: "invalid_state" as const, status: "empty order" };

        await run(
          `UPDATE delivery_orders
           SET status = 'accepted', accepted_at = NOW(), prep_estimate_minutes = $2,
               estimated_ready_at = NOW() + ($2 * INTERVAL '1 minute'), updated_at = NOW()
           WHERE id = $1`,
          [orderId, prepMinutes],
        );
        const tickets = new Map<"kitchen" | "bar", Array<Record<string, unknown>>>();
        for (const line of orderLines.rows) {
          const ticketLines = tickets.get(line.prep_station) ?? [];
          ticketLines.push({
            item: {
              id: line.item_id ?? line.id,
              property_id: scope.propertyId,
              outlet_id: outletId,
              name: line.item_name,
              sku: `DELIVERY-${order.order_number}`,
              unit: "each",
              category: "food",
              price: Number(line.unit_price),
              stock: 0,
              reorder_level: 0,
              stock_tracked: false,
              is_active: true,
              prep_station: line.prep_station,
            },
            quantity: Number(line.quantity),
            instructions: line.instructions,
          });
          tickets.set(line.prep_station, ticketLines);
        }
        for (const [station, ticketLines] of tickets) {
          await run(
            `INSERT INTO delivery_order_kots (property_id, outlet_id, order_id, station, lines)
             VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [scope.propertyId, outletId, orderId, station, JSON.stringify(ticketLines)],
          );
        }
        eventType = "accepted";
        customerMessage = `The restaurant accepted order ${order.order_number}. Preparation is estimated at ${prepMinutes} minutes.`;
        eventData = { prep_estimate_minutes: prepMinutes };
      } else if (action === "decline") {
        if (!["pending_review", "awaiting_substitution"].includes(order.status) || order.payment_status !== "paid") {
          return { outcome: "invalid_state" as const, status: order.status };
        }
        await run(
          `UPDATE delivery_orders
           SET status = 'declined', declined_at = NOW(), decline_reason = $2, updated_at = NOW()
           WHERE id = $1`,
          [orderId, reason],
        );
        eventType = "declined";
        customerMessage = `The restaurant declined order ${order.order_number}. Please contact the restaurant about the payment.`;
        eventData = { reason };
      } else if (action === "offer_substitution") {
        if (!["pending_review", "awaiting_substitution"].includes(order.status) || order.payment_status !== "paid") {
          return { outcome: "invalid_state" as const, status: order.status };
        }
        const [lineResult, itemResult] = await Promise.all([
          run<{ id: string; item_id: string | null; item_name: string; line_status: string }>(
            `SELECT id, item_id, item_name, line_status
             FROM delivery_order_lines WHERE id = $1 AND order_id = $2
             FOR UPDATE`,
            [lineId, orderId],
          ),
          run<{ id: string; name: string; price: string; stock_tracked: boolean; available: boolean }>(
            `SELECT i.id, i.name, i.price, i.stock_tracked,
                    CASE WHEN i.stock_tracked THEN COALESCE(sl.quantity, 0) > 0 ELSE TRUE END AS available
             FROM items i
             JOIN item_outlets io ON io.item_id = i.id AND io.property_id = i.property_id
             LEFT JOIN stock_levels sl ON sl.item_id = i.id AND sl.outlet_id = io.outlet_id
               AND sl.warehouse = CASE WHEN i.prep_station = 'bar' THEN 'bar' ELSE 'kitchen' END
             WHERE i.id = $1 AND io.outlet_id = $2 AND i.is_active = TRUE AND i.item_type = 'menu'`,
            [offeredItemId, outletId],
          ),
        ]);
        const line = lineResult.rows[0];
        const item = itemResult.rows[0];
        if (!line || !item || !item.available ||
            !["active", "unavailable"].includes(line.line_status) || item.id === line.item_id) {
          return { outcome: "invalid_substitution" as const };
        }
        await run(
          `UPDATE delivery_order_lines
           SET line_status = 'substitution_offered', offered_item_id = $2,
               offered_item_name = $3, offered_unit_price = $4,
               substitution_response = 'pending', updated_at = NOW()
           WHERE id = $1`,
          [lineId, item.id, item.name, Number(item.price)],
        );
        await run(
          `UPDATE delivery_orders SET status = 'awaiting_substitution', updated_at = NOW()
           WHERE id = $1`,
          [orderId],
        );
        eventType = "substitution_offered";
        customerMessage = `The restaurant is out of ${line.item_name}. Please review the suggested alternative: ${item.name}.`;
        eventData = {
          line_id: lineId,
          unavailable_item_name: line.item_name,
          offered_item_id: item.id,
          offered_item_name: item.name,
          offered_unit_price: Number(item.price),
        };
      } else {
        if (!["accepted", "preparing", "ready_for_pickup"].includes(order.status)) {
          return { outcome: "invalid_state" as const, status: order.status };
        }
        const assigned = await run<{ id: string }>(
          `SELECT u.id
           FROM users u
           JOIN user_assignments ua ON ua.user_id = u.id
           JOIN roles r ON r.id = ua.role_id
           WHERE u.id = $1 AND u.is_active = TRUE AND ua.is_active = TRUE
             AND ua.property_id = $2 AND (ua.outlet_id = $3 OR ua.outlet_id IS NULL)
             AND (r.permissions @> '["delivery:rider"]'::jsonb OR r.permissions @> '["*"]'::jsonb)
           LIMIT 1`,
          [riderId, scope.propertyId, outletId],
        );
        if (!assigned.rows[0]) return { outcome: "invalid_rider" as const };
        await run(
          `UPDATE delivery_orders SET assigned_rider_id = $2, updated_at = NOW() WHERE id = $1`,
          [orderId, riderId],
        );
        eventType = "rider_assigned";
        eventData = { rider_id: riderId };
      }

      const event = await run<{ id: string }>(
        `INSERT INTO delivery_order_events
           (property_id, outlet_id, order_id, actor_type, actor_user_id, event_type, customer_message, event_data)
         VALUES ($1, $2, $3, 'staff', $4, $5, $6, $7::jsonb)
         RETURNING id`,
        [scope.propertyId, outletId, orderId, auth.userId, eventType, customerMessage, JSON.stringify(eventData)],
      );
      if (customerMessage) {
        await run(
          `INSERT INTO delivery_sms_outbox
             (property_id, outlet_id, order_id, event_id, recipient_phone, message)
           SELECT $1, $2, $3, $4, customer_phone, $5
           FROM delivery_orders WHERE id = $3`,
          [scope.propertyId, outletId, orderId, event.rows[0].id, customerMessage],
        );
      }
      await run(
        `INSERT INTO audit_log
           (company_id, property_id, outlet_id, actor_user_id, action_type, resource_type, resource_id, payload_after)
         VALUES ($1, $2, $3, $4, $5, 'delivery_orders', $6, $7::jsonb)`,
        [
          order.company_id,
          scope.propertyId,
          outletId,
          auth.userId,
          `DELIVERY.${String(action).toUpperCase()}`,
          orderId,
          JSON.stringify({ event_type: eventType, ...eventData }),
        ],
      );
      return { outcome: "updated" as const, event_type: eventType, customer_message: customerMessage };
    });

    if (result.outcome === "not_found") return NextResponse.json({ success: false, message: "Delivery order not found." }, { status: 404 });
    if (result.outcome === "invalid_state") {
      return NextResponse.json({ success: false, message: `This action is not available while the order is ${result.status}.` }, { status: 409 });
    }
    if (result.outcome === "invalid_substitution") {
      return NextResponse.json({ success: false, message: "Choose an active menu item as the alternative." }, { status: 400 });
    }
    if (result.outcome === "invalid_rider") {
      return NextResponse.json({ success: false, message: "Choose an active rider assigned to this property or outlet." }, { status: 400 });
    }
    return NextResponse.json({
      success: true,
      message: result.customer_message ?? "Delivery order updated.",
      event_type: result.event_type,
    });
  } catch (error) {
    console.error("Failed to update a delivery order.", error);
    return NextResponse.json({ success: false, message: "The delivery order was not updated." }, { status: 500 });
  }
}
