import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { databaseReady, query } from "@/lib/db/postgres";
import { distanceBetweenKm, estimateTravelMinutes } from "@/lib/delivery/geo";
import { trackingTokenMatches } from "@/lib/delivery/tracking-token";
import type { DeliveryOrderLine } from "@/lib/types/database";

export const runtime = "nodejs";

interface PublicOrderRow extends QueryResultRow {
  id: string;
  order_number: string;
  tracking_token_hash: string;
  customer_name: string;
  delivery_address: string;
  apartment_or_landmark: string | null;
  dropoff_latitude: string;
  dropoff_longitude: string;
  subtotal: string;
  delivery_fee: string;
  total: string;
  status: string;
  payment_status: string;
  prep_estimate_minutes: number | null;
  estimated_ready_at: Date | null;
  assigned_rider_id: string | null;
  created_at: Date;
  updated_at: Date;
  average_rider_speed_kmh: string;
  lines: DeliveryOrderLine[];
}

function trackingToken(request: Request) {
  const value = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  return value;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "Order tracking is temporarily unavailable." }, { status: 503 });
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return NextResponse.json({ success: false, message: "Order not found." }, { status: 404 });
  }
  const token = trackingToken(request);
  if (!/^[a-zA-Z0-9_-]{32,64}$/.test(token)) {
    return NextResponse.json({ success: false, message: "Order tracking access is invalid." }, { status: 401 });
  }

  try {
    const result = await query<PublicOrderRow>(
      `SELECT d.id, d.order_number, d.tracking_token_hash, d.customer_name,
              d.delivery_address, d.apartment_or_landmark,
              d.dropoff_latitude, d.dropoff_longitude, d.subtotal, d.delivery_fee,
              d.total, d.status, d.payment_status, d.prep_estimate_minutes,
              d.estimated_ready_at, d.assigned_rider_id, d.created_at, d.updated_at,
              COALESCE(ds.average_rider_speed_kmh, 18)::text AS average_rider_speed_kmh,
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
                    'offered_item_name', line.offered_item_name,
                    'offered_unit_price', line.offered_unit_price,
                    'substitution_response', line.substitution_response
                  ) ORDER BY line.created_at
                ) FILTER (WHERE line.id IS NOT NULL),
                '[]'::jsonb
              ) AS lines
       FROM delivery_orders d
       LEFT JOIN delivery_settings ds ON ds.property_id = d.property_id AND ds.outlet_id = d.outlet_id
       LEFT JOIN delivery_order_lines line ON line.order_id = d.id
       WHERE d.id = $1
       GROUP BY d.id, ds.average_rider_speed_kmh`,
      [id],
    );
    const order = result.rows[0];
    if (!order || !trackingTokenMatches(token, order.tracking_token_hash)) {
      return NextResponse.json({ success: false, message: "Order not found." }, { status: 404 });
    }

    const [events, location] = await Promise.all([
      query<{ event_type: string; customer_message: string; created_at: Date }>(
        `SELECT event_type, customer_message, created_at
         FROM delivery_order_events
         WHERE order_id = $1 AND customer_message IS NOT NULL
         ORDER BY created_at`,
        [id],
      ),
      order.status === "picked_up" || order.status === "arrived"
        ? query<{ latitude: string; longitude: string; recorded_at: Date }>(
          `SELECT latitude, longitude, recorded_at
           FROM delivery_rider_locations
           WHERE order_id = $1 AND rider_id = $2`,
          [id, order.assigned_rider_id],
        )
        : Promise.resolve({ rows: [] as { latitude: string; longitude: string; recorded_at: Date }[] }),
    ]);

    let estimatedArrivalAt: string | null = null;
    let remainingDistanceKm: number | null = null;
    const storedRiderLocation = location.rows[0];
    const riderLocation = storedRiderLocation &&
      Date.now() - new Date(storedRiderLocation.recorded_at).getTime() < 120_000
      ? storedRiderLocation
      : null;
    if (riderLocation) {
      remainingDistanceKm = distanceBetweenKm(
        { latitude: Number(riderLocation.latitude), longitude: Number(riderLocation.longitude) },
        { latitude: Number(order.dropoff_latitude), longitude: Number(order.dropoff_longitude) },
      );
      estimatedArrivalAt = new Date(
        Date.now() + estimateTravelMinutes(remainingDistanceKm, Number(order.average_rider_speed_kmh)) * 60_000,
      ).toISOString();
    }

    return NextResponse.json({
      success: true,
      order: {
        id: order.id,
        order_number: order.order_number,
        customer_name: order.customer_name,
        delivery_address: order.delivery_address,
        apartment_or_landmark: order.apartment_or_landmark,
        dropoff_latitude: Number(order.dropoff_latitude),
        dropoff_longitude: Number(order.dropoff_longitude),
        subtotal: Number(order.subtotal),
        delivery_fee: Number(order.delivery_fee),
        total: Number(order.total),
        status: order.status,
        payment_status: order.payment_status,
        prep_estimate_minutes: order.prep_estimate_minutes,
        estimated_ready_at: order.estimated_ready_at,
        estimated_arrival_at: estimatedArrivalAt,
        remaining_distance_km: remainingDistanceKm,
        rider_location: riderLocation ? {
          latitude: Number(riderLocation.latitude),
          longitude: Number(riderLocation.longitude),
          recorded_at: riderLocation.recorded_at,
        } : null,
        lines: order.lines,
        events: events.rows,
        created_at: order.created_at,
        updated_at: order.updated_at,
      },
    }, { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch (error) {
    console.error("Failed to load a public delivery order.", error);
    return NextResponse.json({ success: false, message: "Order tracking could not be loaded." }, { status: 500 });
  }
}
