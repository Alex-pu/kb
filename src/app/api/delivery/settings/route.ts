import { NextResponse } from "next/server";
import type { QueryResultRow } from "pg";
import { assertOutletAccess, getAuthContext, hasPermission } from "@/lib/auth/require-session";
import { databaseReady, withUserContext } from "@/lib/db/postgres";
import type { DeliverySettings } from "@/lib/types/database";

export const runtime = "nodejs";

interface SettingsRow extends QueryResultRow {
  enabled: boolean;
  origin_latitude: string | null;
  origin_longitude: string | null;
  delivery_radius_km: string;
  delivery_fee: string;
  average_rider_speed_kmh: string;
}

function dto(row: SettingsRow | undefined): DeliverySettings {
  return {
    enabled: row?.enabled ?? false,
    origin_latitude: row?.origin_latitude === null || row?.origin_latitude === undefined
      ? null
      : Number(row.origin_latitude),
    origin_longitude: row?.origin_longitude === null || row?.origin_longitude === undefined
      ? null
      : Number(row.origin_longitude),
    delivery_radius_km: Number(row?.delivery_radius_km ?? 4),
    delivery_fee: Number(row?.delivery_fee ?? 0),
    average_rider_speed_kmh: Number(row?.average_rider_speed_kmh ?? 18),
  };
}

function validNumber(value: unknown, min: number, max: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

export async function GET(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });

  const outletId = new URL(request.url).searchParams.get("outlet_id") || "";
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope) return NextResponse.json({ success: false, message: "You are not assigned to this outlet." }, { status: 403 });
  if (!hasPermission(auth.bundle, scope.propertyId, "delivery:manage")) {
    return NextResponse.json({ success: false, message: "You do not have permission to manage delivery." }, { status: 403 });
  }

  try {
    const result = await withUserContext(auth.userId, async (run) => {
      const [settings, riders] = await Promise.all([
        run<SettingsRow>(
          `SELECT enabled, origin_latitude, origin_longitude, delivery_radius_km,
                  delivery_fee, average_rider_speed_kmh
           FROM delivery_settings WHERE property_id = $1 AND outlet_id = $2`,
          [scope.propertyId, outletId],
        ),
        run<{ id: string; full_name: string }>(
          `SELECT DISTINCT u.id, u.full_name
           FROM users u
           JOIN user_assignments ua ON ua.user_id = u.id
           JOIN roles r ON r.id = ua.role_id
           WHERE ua.property_id = $1 AND ua.is_active = TRUE AND u.is_active = TRUE
             AND (ua.outlet_id = $2 OR ua.outlet_id IS NULL)
             AND (r.permissions @> '["delivery:rider"]'::jsonb OR r.permissions @> '["*"]'::jsonb)
           ORDER BY u.full_name`,
          [scope.propertyId, outletId],
        ),
      ]);
      return { settings: settings.rows[0], riders: riders.rows };
    });

    return NextResponse.json({
      success: true,
      settings: dto(result.settings),
      riders: result.riders,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to load delivery settings.", error);
    return NextResponse.json({ success: false, message: "Delivery settings could not be loaded." }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Invalid settings.");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ success: false, message: "Request body must be a JSON object." }, { status: 400 });
  }

  const outletId = typeof body.outlet_id === "string" ? body.outlet_id : "";
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope) return NextResponse.json({ success: false, message: "You are not assigned to this outlet." }, { status: 403 });
  if (!hasPermission(auth.bundle, scope.propertyId, "delivery:manage")) {
    return NextResponse.json({ success: false, message: "You do not have permission to manage delivery." }, { status: 403 });
  }

  const enabled = body.enabled;
  const latitude = body.origin_latitude === null ? null : validNumber(body.origin_latitude, -90, 90);
  const longitude = body.origin_longitude === null ? null : validNumber(body.origin_longitude, -180, 180);
  const radius = validNumber(body.delivery_radius_km, 0.1, 100);
  const fee = validNumber(body.delivery_fee, 0, 1000000);
  const speed = validNumber(body.average_rider_speed_kmh, 1, 100);

  if (typeof enabled !== "boolean" ||
      (body.origin_latitude !== null && latitude === null) ||
      (body.origin_longitude !== null && longitude === null) ||
      (latitude === null) !== (longitude === null) ||
      radius === null || fee === null || speed === null ||
      (enabled && (latitude === null || longitude === null))) {
    return NextResponse.json({ success: false, message: "Provide a valid origin pin, radius, flat fee, rider speed, and enabled state." }, { status: 400 });
  }

  try {
    const result = await withUserContext(auth.userId, async (run) => {
      const saved = await run<SettingsRow>(
        `INSERT INTO delivery_settings (
           property_id, outlet_id, enabled, origin_latitude, origin_longitude,
           delivery_radius_km, delivery_fee, average_rider_speed_kmh, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (property_id, outlet_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           origin_latitude = EXCLUDED.origin_latitude,
           origin_longitude = EXCLUDED.origin_longitude,
           delivery_radius_km = EXCLUDED.delivery_radius_km,
           delivery_fee = EXCLUDED.delivery_fee,
           average_rider_speed_kmh = EXCLUDED.average_rider_speed_kmh,
           updated_at = NOW()
         RETURNING enabled, origin_latitude, origin_longitude, delivery_radius_km,
                   delivery_fee, average_rider_speed_kmh`,
        [scope.propertyId, outletId, enabled, latitude, longitude, radius, fee, speed],
      );
      await run(
        `INSERT INTO audit_log
           (company_id, property_id, outlet_id, actor_user_id, action_type, resource_type, payload_after)
         VALUES ($1, $2, $3, $4, 'DELIVERY.SETTINGS_UPDATE', 'delivery_settings', $5::jsonb)`,
        [
          auth.bundle.company.id,
          scope.propertyId,
          outletId,
          auth.userId,
          JSON.stringify(dto(saved.rows[0])),
        ],
      );
      return saved.rows[0];
    });
    return NextResponse.json({ success: true, settings: dto(result) });
  } catch (error) {
    console.error("Failed to save delivery settings.", error);
    return NextResponse.json({ success: false, message: "Delivery settings were not saved." }, { status: 500 });
  }
}
