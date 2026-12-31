import { NextResponse } from "next/server";
import type { PoolClient, QueryResultRow } from "pg";
import { databaseReady, getPool } from "@/lib/db/postgres";
import { distanceBetweenKm, isValidCoordinates } from "@/lib/delivery/geo";
import { hashTrackingToken } from "@/lib/delivery/tracking-token";

export const runtime = "nodejs";

interface CheckoutLine {
  item_id: string;
  quantity: number;
  instructions?: string;
}

interface CheckoutBody {
  outlet_id?: unknown;
  idempotency_key?: unknown;
  tracking_token?: unknown;
  customer_name?: unknown;
  customer_phone?: unknown;
  delivery_address?: unknown;
  apartment_or_landmark?: unknown;
  dropoff_latitude?: unknown;
  dropoff_longitude?: unknown;
  terms_accepted?: unknown;
  lines?: unknown;
}

interface CheckoutItem extends QueryResultRow {
  id: string;
  name: string;
  price: string;
  prep_station: "kitchen" | "bar";
  stock_tracked: boolean;
  available: boolean;
}

function parseLines(value: unknown): CheckoutLine[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 30) return null;
  const parsed: CheckoutLine[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const line = raw as Record<string, unknown>;
    const itemId = typeof line.item_id === "string" ? line.item_id : "";
    const quantity = line.quantity;
    const instructions = line.instructions;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(itemId) ||
        typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 30 ||
        (instructions !== undefined && (typeof instructions !== "string" || instructions.trim().length > 500)) ||
        seen.has(itemId)) return null;
    seen.add(itemId);
    parsed.push({ item_id: itemId, quantity, instructions: typeof instructions === "string" ? instructions.trim() : undefined });
  }
  return parsed;
}

function normalizeKenyanPhone(value: string) {
  const digits = value.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `254${digits.slice(1)}`;
  if (digits.length === 9 && (digits.startsWith("7") || digits.startsWith("1"))) return `254${digits}`;
  return "";
}

async function findExistingOrder(
  client: PoolClient,
  outletId: string,
  idempotencyKey: string,
  trackingTokenHash: string,
) {
  const existing = await client.query<{ id: string; order_number: string; total: string; status: string; payment_status: string; tracking_token_hash: string }>(
    `SELECT id, order_number, total, status, payment_status, tracking_token_hash
     FROM delivery_orders WHERE outlet_id = $1 AND idempotency_key = $2`,
    [outletId, idempotencyKey],
  );
  const row = existing.rows[0];
  if (!row) return null;
  if (row.tracking_token_hash !== trackingTokenHash) return { conflict: true as const };
  return {
    conflict: false as const,
    order: {
      id: row.id,
      order_number: row.order_number,
      total: Number(row.total),
      status: row.status,
      payment_status: row.payment_status,
    },
  };
}

export async function POST(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "Delivery checkout is temporarily unavailable." }, { status: 503 });

  let body: CheckoutBody;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Invalid checkout.");
    body = parsed as CheckoutBody;
  } catch {
    return NextResponse.json({ success: false, message: "Request body must be a JSON object." }, { status: 400 });
  }

  const outletId = typeof body.outlet_id === "string" ? body.outlet_id : "";
  const idempotencyKey = typeof body.idempotency_key === "string" ? body.idempotency_key : "";
  const trackingToken = typeof body.tracking_token === "string" ? body.tracking_token : "";
  const customerName = typeof body.customer_name === "string" ? body.customer_name.trim() : "";
  const customerPhone = typeof body.customer_phone === "string" ? normalizeKenyanPhone(body.customer_phone) : "";
  const address = typeof body.delivery_address === "string" ? body.delivery_address.trim() : "";
  const apartment = typeof body.apartment_or_landmark === "string" ? body.apartment_or_landmark.trim() : "";
  const latitude = Number(body.dropoff_latitude);
  const longitude = Number(body.dropoff_longitude);
  const lines = parseLines(body.lines);

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(outletId) ||
      !/^[a-zA-Z0-9_-]{16,120}$/.test(idempotencyKey) ||
      !/^[a-zA-Z0-9_-]{32,64}$/.test(trackingToken) ||
      !customerName || customerName.length > 160 ||
      !customerPhone || !address || address.length > 500 || apartment.length > 240 ||
      !isValidCoordinates({ latitude, longitude }) || body.terms_accepted !== true || !lines) {
    return NextResponse.json({ success: false, message: "Check your contact, address, location, and order items before checkout." }, { status: 400 });
  }

  const pool = getPool();
  if (!pool) return NextResponse.json({ success: false, message: "Delivery checkout is temporarily unavailable." }, { status: 503 });
  const client = await pool.connect();
  const tokenHash = hashTrackingToken(trackingToken);

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [outletId, idempotencyKey]);
    const duplicate = await findExistingOrder(client, outletId, idempotencyKey, tokenHash);
    if (duplicate?.conflict) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "This checkout request was already used. Refresh the page and try again." }, { status: 409 });
    }
    if (duplicate) {
      await client.query("COMMIT");
      return NextResponse.json({ success: true, order: duplicate.order, tracking_token: trackingToken }, { status: 200 });
    }

    const settingsResult = await client.query<{
      property_id: string;
      outlet_id: string;
      enabled: boolean;
      origin_latitude: string | null;
      origin_longitude: string | null;
      delivery_radius_km: string;
      delivery_fee: string;
    }>(
      `SELECT p.id AS property_id, o.id AS outlet_id, ds.enabled, ds.origin_latitude,
              ds.origin_longitude, ds.delivery_radius_km, ds.delivery_fee
       FROM outlets o
       JOIN properties p ON p.id = o.property_id
       JOIN delivery_settings ds ON ds.property_id = p.id AND ds.outlet_id = o.id
       WHERE o.id = $1 AND o.is_active = TRUE AND p.is_active = TRUE AND ds.enabled = TRUE
         AND o.outlet_type IN ('restaurant', 'bar')
       FOR SHARE OF ds`,
      [outletId],
    );
    const settings = settingsResult.rows[0];
    if (!settings || settings.origin_latitude === null || settings.origin_longitude === null) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "This restaurant is not currently accepting delivery orders." }, { status: 409 });
    }

    const distanceKm = distanceBetweenKm(
      { latitude: Number(settings.origin_latitude), longitude: Number(settings.origin_longitude) },
      { latitude, longitude },
    );
    if (distanceKm > Number(settings.delivery_radius_km)) {
      await client.query("ROLLBACK");
      return NextResponse.json({
        success: false,
        message: `This address is outside the ${Number(settings.delivery_radius_km)} km delivery area.`,
      }, { status: 422 });
    }

    const itemIds = lines.map((line) => line.item_id);
    const itemResult = await client.query<CheckoutItem>(
      `SELECT i.id, i.name, i.price, i.prep_station, i.stock_tracked,
              CASE WHEN i.stock_tracked THEN COALESCE(sl.quantity, 0) > 0 ELSE TRUE END AS available
       FROM items i
       JOIN item_outlets io ON io.item_id = i.id AND io.property_id = i.property_id
       LEFT JOIN stock_levels sl ON sl.item_id = i.id AND sl.outlet_id = io.outlet_id
         AND sl.warehouse = CASE WHEN i.prep_station = 'bar' THEN 'bar' ELSE 'kitchen' END
       WHERE i.id = ANY($1::uuid[]) AND io.outlet_id = $2
         AND i.is_active = TRUE AND i.item_type = 'menu'`,
      [itemIds, outletId],
    );
    const items = new Map(itemResult.rows.map((item) => [item.id, item]));
    if (items.size !== lines.length) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "One or more menu items are no longer available. Refresh the menu and review your cart." }, { status: 409 });
    }
    if (itemResult.rows.some((item) => !item.available)) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "One or more menu items just sold out. Refresh the menu and review your cart." }, { status: 409 });
    }

    const subtotal = Math.round(lines.reduce((sum, line) => sum + Number(items.get(line.item_id)!.price) * line.quantity, 0) * 100) / 100;
    const deliveryFee = Number(settings.delivery_fee);
    const total = Math.round((subtotal + deliveryFee) * 100) / 100;
    if (!Number.isInteger(total)) {
      await client.query("ROLLBACK");
      return NextResponse.json({ success: false, message: "M-Pesa checkout requires a whole-shilling total. Contact the restaurant to complete this order." }, { status: 422 });
    }

    const counter = await client.query<{ order_number: string }>(
      `INSERT INTO delivery_order_number_counters (outlet_id, next_number)
       VALUES ($1, 2)
       ON CONFLICT (outlet_id) DO UPDATE
         SET next_number = delivery_order_number_counters.next_number + 1
       RETURNING 'D' || LPAD((next_number - 1)::text, 6, '0') AS order_number`,
      [outletId],
    );
    const orderNumber = counter.rows[0].order_number;
    const inserted = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO delivery_orders (
         property_id, outlet_id, order_number, idempotency_key, tracking_token_hash,
         customer_name, customer_phone, delivery_address, apartment_or_landmark,
         dropoff_latitude, dropoff_longitude, delivery_distance_km,
         subtotal, delivery_fee, total, status, payment_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
               'awaiting_payment', 'pending')
       RETURNING id, created_at`,
      [
        settings.property_id, outletId, orderNumber, idempotencyKey, tokenHash,
        customerName, customerPhone, address, apartment || null,
        latitude, longitude, distanceKm, subtotal, deliveryFee, total,
      ],
    );
    const orderId = inserted.rows[0].id;

    for (const line of lines) {
      const item = items.get(line.item_id)!;
      await client.query(
        `INSERT INTO delivery_order_lines (
           order_id, original_item_id, original_item_name, original_unit_price,
           item_id, item_name, unit_price, quantity, prep_station, instructions
         )
         VALUES ($1, $2, $3, $4, $2, $3, $4, $5, $6, $7)`,
        [orderId, item.id, item.name, Number(item.price), line.quantity, item.prep_station, line.instructions || null],
      );
    }
    await client.query(
      `INSERT INTO delivery_order_events
         (property_id, outlet_id, order_id, actor_type, event_type, customer_message)
       VALUES ($1, $2, $3, 'customer', 'checkout_started', 'Order submitted. Waiting for M-Pesa payment.')`,
      [settings.property_id, outletId, orderId],
    );
    await client.query("COMMIT");

    return NextResponse.json({
      success: true,
      order: {
        id: orderId,
        order_number: orderNumber,
        total,
        status: "awaiting_payment",
        payment_status: "pending",
        created_at: inserted.rows[0].created_at,
      },
      tracking_token: trackingToken,
    }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Failed to create a delivery checkout.", error);
    return NextResponse.json({ success: false, message: "The order could not be submitted. Please try again." }, { status: 500 });
  } finally {
    client.release();
  }
}
