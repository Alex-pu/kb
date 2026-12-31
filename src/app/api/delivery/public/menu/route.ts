import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { databaseReady, query } from "@/lib/db/postgres";

export const runtime = "nodejs";

interface DeliveryMenuRow extends QueryResultRow {
  id: string;
  property_id: string;
  outlet_id: string;
  property_name: string;
  outlet_name: string;
  currency: string;
  item_id: string | null;
  item_name: string | null;
  category: string | null;
  price: string | null;
  prep_station: "kitchen" | "bar" | null;
  stock_tracked: boolean | null;
  available: boolean | null;
  enabled: boolean | null;
  origin_latitude: string | null;
  origin_longitude: string | null;
  delivery_radius_km: string | null;
  delivery_fee: string | null;
  average_rider_speed_kmh: string | null;
}

export async function GET(request: Request) {
  if (!databaseReady()) {
    return NextResponse.json({ success: false, message: "Delivery ordering is temporarily unavailable." }, { status: 503 });
  }

  const outletId = new URL(request.url).searchParams.get("outlet_id");
  if (!outletId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(outletId)) {
    return NextResponse.json({ success: false, message: "A valid outlet_id is required." }, { status: 400 });
  }

  try {
    const result = await query<DeliveryMenuRow>(
      `SELECT p.id, o.id AS outlet_id, p.name AS property_name, o.name AS outlet_name,
              c.currency, ds.enabled, ds.origin_latitude, ds.origin_longitude,
              ds.delivery_radius_km, ds.delivery_fee, ds.average_rider_speed_kmh,
              i.id AS item_id, i.name AS item_name, cat.name AS category, i.price,
              i.prep_station, i.stock_tracked,
              CASE WHEN i.stock_tracked THEN COALESCE(sl.quantity, 0) > 0 ELSE TRUE END AS available
       FROM outlets o
       JOIN properties p ON p.id = o.property_id
       JOIN companies c ON c.id = p.company_id
       LEFT JOIN delivery_settings ds ON ds.property_id = p.id AND ds.outlet_id = o.id
       LEFT JOIN item_outlets io ON io.outlet_id = o.id AND io.property_id = p.id
       LEFT JOIN items i ON i.id = io.item_id AND i.property_id = io.property_id
         AND i.is_active = TRUE AND i.item_type = 'menu'
       LEFT JOIN categories cat ON cat.id = i.category_id
       LEFT JOIN stock_levels sl ON sl.item_id = i.id AND sl.outlet_id = o.id
         AND sl.warehouse = CASE WHEN i.prep_station = 'bar' THEN 'bar' ELSE 'kitchen' END
       WHERE o.id = $1 AND o.is_active = TRUE AND p.is_active = TRUE
         AND o.outlet_type IN ('restaurant', 'bar')
       ORDER BY cat.name NULLS LAST, i.name`,
      [outletId],
    );

    if (result.rows.length === 0) {
      return NextResponse.json({ success: false, message: "This restaurant is not available for delivery." }, { status: 404 });
    }

    const first = result.rows[0];
    return NextResponse.json({
      success: true,
      restaurant: {
        property_id: first.id,
        property_name: first.property_name,
        outlet_id: first.outlet_id,
        outlet_name: first.outlet_name,
        currency: first.currency,
        accepting_orders: first.enabled === true &&
          first.origin_latitude !== null && first.origin_longitude !== null,
        origin: first.origin_latitude === null || first.origin_longitude === null
          ? null
          : { latitude: Number(first.origin_latitude), longitude: Number(first.origin_longitude) },
        delivery_radius_km: Number(first.delivery_radius_km ?? 0),
        delivery_fee: Number(first.delivery_fee ?? 0),
      },
      items: result.rows.flatMap((row) => row.item_id === null ? [] : [{
        id: row.item_id,
        name: row.item_name,
        category: row.category ?? "Menu",
        price: Number(row.price),
        prep_station: row.prep_station,
        available: row.available === true,
      }]),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to load the public delivery menu.", error);
    return NextResponse.json({ success: false, message: "The delivery menu could not be loaded." }, { status: 500 });
  }
}
