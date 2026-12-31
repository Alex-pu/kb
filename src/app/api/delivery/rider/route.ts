import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { assertOutletAccess, getAuthContext, hasPermission } from "@/lib/auth/require-session";
import { databaseReady, withUserContext } from "@/lib/db/postgres";
import { isValidCoordinates } from "@/lib/delivery/geo";
import type { DeliveryOrder, DeliveryOrderLine } from "@/lib/types/database";

export const runtime = "nodejs";

interface RiderOrderRow extends QueryResultRow {
  id: string;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  delivery_address: string;
  apartment_or_landmark: string | null;
  dropoff_latitude: string;
  dropoff_longitude: string;
  delivery_distance_km: string;
  total: string;
  status: DeliveryOrder["status"];
  created_at: Date;
  lines: DeliveryOrderLine[];
}

interface RiderBody {
  outlet_id?: unknown;
  order_id?: unknown;
  action?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  accuracy_m?: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function hasRiderAssignment(
  userId: string,
  propertyId: string,
  outletId: string,
  run: typeof import("@/lib/db/postgres").query,
) {
  const result = await run<{ allowed: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM user_assignments ua
       JOIN roles r ON r.id = ua.role_id
       WHERE ua.user_id = $1 AND ua.property_id = $2
         AND ua.is_active = TRUE AND (ua.outlet_id = $3 OR ua.outlet_id IS NULL)
         AND (r.permissions @> '["delivery:rider"]'::jsonb OR r.permissions @> '["*"]'::jsonb)
     ) AS allowed`,
    [userId, propertyId, outletId],
  );
  return result.rows[0]?.allowed === true;
}

export async function GET(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  const outletId = new URL(request.url).searchParams.get("outlet_id") || "";
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope || !hasPermission(auth.bundle, scope.propertyId, "delivery:rider")) {
    return NextResponse.json({ success: false, message: "You are not assigned as a rider for this outlet." }, { status: 403 });
  }

  try {
    const orders = await withUserContext(auth.userId, async (run) => {
      if (!await hasRiderAssignment(auth.userId, scope.propertyId, outletId, run)) return null;
      return run<RiderOrderRow>(
        `SELECT d.id, d.order_number, d.customer_name, d.customer_phone,
                d.delivery_address, d.apartment_or_landmark, d.dropoff_latitude,
                d.dropoff_longitude, d.delivery_distance_km, d.total, d.status, d.created_at,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'id', line.id,
                      'original_item_name', line.original_item_name,
                      'item_name', line.item_name,
                      'quantity', line.quantity,
                      'instructions', line.instructions,
                      'line_status', line.line_status
                    ) ORDER BY line.created_at
                  ) FILTER (WHERE line.id IS NOT NULL),
                  '[]'::jsonb
                ) AS lines
         FROM delivery_orders d
         LEFT JOIN delivery_order_lines line ON line.order_id = d.id
         WHERE d.outlet_id = $1 AND d.assigned_rider_id = $2
           AND d.status IN ('ready_for_pickup', 'picked_up', 'arrived')
         GROUP BY d.id
         ORDER BY CASE d.status WHEN 'ready_for_pickup' THEN 0 WHEN 'picked_up' THEN 1 ELSE 2 END,
                  d.created_at`,
        [outletId, auth.userId],
      );
    });
    if (!orders) return NextResponse.json({ success: false, message: "You are not assigned as a rider for this outlet." }, { status: 403 });
    return NextResponse.json({
      success: true,
      orders: orders.rows.map((row) => ({
        id: row.id,
        order_number: row.order_number,
        customer_name: row.customer_name,
        customer_phone: row.customer_phone,
        delivery_address: row.delivery_address,
        apartment_or_landmark: row.apartment_or_landmark,
        dropoff_latitude: Number(row.dropoff_latitude),
        dropoff_longitude: Number(row.dropoff_longitude),
        delivery_distance_km: Number(row.delivery_distance_km),
        total: Number(row.total),
        status: row.status,
        lines: row.lines,
        created_at: row.created_at.toISOString(),
      })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to load rider deliveries.", error);
    return NextResponse.json({ success: false, message: "Assigned deliveries could not be loaded." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });

  let body: RiderBody;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Invalid body.");
    body = parsed as RiderBody;
  } catch {
    return NextResponse.json({ success: false, message: "Request body must be valid JSON." }, { status: 400 });
  }
  const outletId = typeof body.outlet_id === "string" ? body.outlet_id : "";
  const orderId = typeof body.order_id === "string" ? body.order_id : "";
  const action = body.action;
  if (!UUID_PATTERN.test(outletId) || !UUID_PATTERN.test(orderId) ||
      !["location", "picked_up", "arrived", "delivered"].includes(String(action))) {
    return NextResponse.json({ success: false, message: "A valid outlet, assigned order, and rider action are required." }, { status: 400 });
  }
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope || !hasPermission(auth.bundle, scope.propertyId, "delivery:rider")) {
    return NextResponse.json({ success: false, message: "You are not assigned as a rider for this outlet." }, { status: 403 });
  }

  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  const accuracy = body.accuracy_m === undefined ? null : Number(body.accuracy_m);
  if (action === "location" &&
      (!isValidCoordinates({ latitude, longitude }) ||
       (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 10000)))) {
    return NextResponse.json({ success: false, message: "A valid GPS location and accuracy are required." }, { status: 400 });
  }

  try {
    const result = await withUserContext(auth.userId, async (run) => {
      if (!await hasRiderAssignment(auth.userId, scope.propertyId, outletId, run)) {
        return { outcome: "not_assigned" as const };
      }
      const selected = await run<{
        id: string;
        property_id: string;
        outlet_id: string;
        order_number: string;
        company_id: string;
        status: DeliveryOrder["status"];
        customer_phone: string;
      }>(
        `SELECT d.id, d.property_id, d.outlet_id, d.order_number, p.company_id, d.status, d.customer_phone
         FROM delivery_orders d
         JOIN properties p ON p.id = d.property_id
         WHERE d.id = $1 AND d.outlet_id = $2 AND d.assigned_rider_id = $3
         FOR UPDATE OF d`,
        [orderId, outletId, auth.userId],
      );
      const order = selected.rows[0];
      if (!order) return { outcome: "not_found" as const };

      if (action === "location") {
        if (order.status !== "picked_up" && order.status !== "arrived") {
          return { outcome: "location_unavailable" as const, status: order.status };
        }
        await run(
          `INSERT INTO delivery_rider_locations
             (order_id, property_id, outlet_id, rider_id, latitude, longitude, accuracy_m, recorded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           ON CONFLICT (order_id) DO UPDATE SET
             rider_id = EXCLUDED.rider_id, latitude = EXCLUDED.latitude,
             longitude = EXCLUDED.longitude, accuracy_m = EXCLUDED.accuracy_m,
             recorded_at = NOW()`,
          [orderId, scope.propertyId, outletId, auth.userId, latitude, longitude, accuracy],
        );
        return { outcome: "location_saved" as const };
      }

      const transition = action === "picked_up"
        ? { from: "ready_for_pickup", to: "picked_up", column: "picked_up_at", event: "dispatched", message: `Order ${order.order_number} has been picked up and is on the way.` }
        : action === "arrived"
          ? { from: "picked_up", to: "arrived", column: "arrived_at", event: "arrived", message: `Your rider has arrived with order ${order.order_number}.` }
          : { from: "arrived", to: "delivered", column: "delivered_at", event: "delivered", message: `Order ${order.order_number} has been delivered.` };
      if (order.status !== transition.from) {
        return { outcome: "invalid_transition" as const, status: order.status, expected: transition.from };
      }

      await run(
        `UPDATE delivery_orders
         SET status = $2, ${transition.column} = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [orderId, transition.to],
      );
      const event = await run<{ id: string }>(
        `INSERT INTO delivery_order_events
           (property_id, outlet_id, order_id, actor_type, actor_user_id, event_type, customer_message)
         VALUES ($1, $2, $3, 'rider', $4, $5, $6)
         RETURNING id`,
        [scope.propertyId, outletId, orderId, auth.userId, transition.event, transition.message],
      );
      await run(
        `INSERT INTO delivery_sms_outbox
           (property_id, outlet_id, order_id, event_id, recipient_phone, message)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [scope.propertyId, outletId, orderId, event.rows[0].id, order.customer_phone, transition.message],
      );
      if (action === "delivered") {
        await run(`DELETE FROM delivery_rider_locations WHERE order_id = $1 AND rider_id = $2`, [orderId, auth.userId]);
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
          JSON.stringify({ from: transition.from, to: transition.to }),
        ],
      );
      return { outcome: "status_updated" as const, message: transition.message, status: transition.to };
    });

    if (result.outcome === "not_assigned") return NextResponse.json({ success: false, message: "You are not assigned as a rider for this outlet." }, { status: 403 });
    if (result.outcome === "not_found") return NextResponse.json({ success: false, message: "Assigned delivery not found." }, { status: 404 });
    if (result.outcome === "location_unavailable") {
      return NextResponse.json({ success: false, message: `Location sharing is only active during an assigned delivery, not while ${result.status}.` }, { status: 409 });
    }
    if (result.outcome === "invalid_transition") {
      return NextResponse.json({ success: false, message: `This delivery is ${result.status}; it must be ${result.expected} before this action.` }, { status: 409 });
    }
    return NextResponse.json({
      success: true,
      message: result.outcome === "location_saved" ? "Rider location updated." : result.message,
      status: result.outcome === "status_updated" ? result.status : undefined,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to update a rider delivery.", error);
    return NextResponse.json({ success: false, message: "The rider update could not be saved." }, { status: 500 });
  }
}
