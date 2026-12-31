import { NextResponse } from "next/server";
import { assertOutletAccess, getAuthContext, hasPermission } from "@/lib/auth/require-session";
import { databaseReady, withUserContext } from "@/lib/db/postgres";

export const runtime = "nodejs";

function isDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

export async function GET(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  const auth = await getAuthContext();
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });

  const params = new URL(request.url).searchParams;
  const outletId = params.get("outlet_id") || "";
  const scope = assertOutletAccess(auth.bundle, outletId);
  if (!scope) return NextResponse.json({ success: false, message: "You are not assigned to this outlet." }, { status: 403 });
  if (!hasPermission(auth.bundle, scope.propertyId, "delivery:manage") &&
      !hasPermission(auth.bundle, scope.propertyId, "analytics:read")) {
    return NextResponse.json({ success: false, message: "You do not have permission to view delivery analytics." }, { status: 403 });
  }

  const toDate = params.get("to") || new Date().toISOString().slice(0, 10);
  const fromDate = params.get("from") || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
  if (!isDate(fromDate) || !isDate(toDate) || fromDate > toDate ||
      Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`) > 366 * 86400000) {
    return NextResponse.json({ success: false, message: "Choose a valid date range of no more than one year." }, { status: 400 });
  }

  try {
    const report = await withUserContext(auth.userId, async (run) => {
      const [summary, bestSellers, dailySales] = await Promise.all([
        run<{
          delivered_orders: string;
          gross_sales: string;
          declined_orders: string;
          active_orders: string;
          average_prep_minutes: string | null;
          average_delivery_minutes: string | null;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'delivered') AS delivered_orders,
             COALESCE(SUM(total) FILTER (WHERE status = 'delivered'), 0) AS gross_sales,
             COUNT(*) FILTER (WHERE status = 'declined') AS declined_orders,
             COUNT(*) FILTER (WHERE status NOT IN ('delivered', 'declined')) AS active_orders,
             AVG(EXTRACT(EPOCH FROM (ready_at - prep_started_at)) / 60)
               FILTER (WHERE status IN ('ready_for_pickup', 'picked_up', 'arrived', 'delivered')
                 AND ready_at IS NOT NULL AND prep_started_at IS NOT NULL) AS average_prep_minutes,
             AVG(EXTRACT(EPOCH FROM (delivered_at - picked_up_at)) / 60)
               FILTER (WHERE delivered_at IS NOT NULL AND picked_up_at IS NOT NULL) AS average_delivery_minutes
           FROM delivery_orders
           WHERE outlet_id = $1 AND created_at >= $2::date
             AND created_at < ($3::date + INTERVAL '1 day')`,
          [outletId, fromDate, toDate],
        ),
        run<{ item_name: string; quantity_sold: string }>(
          `SELECT line.item_name, SUM(line.quantity) AS quantity_sold
           FROM delivery_order_lines line
           JOIN delivery_orders d ON d.id = line.order_id
           WHERE d.outlet_id = $1 AND d.status = 'delivered'
             AND d.created_at >= $2::date AND d.created_at < ($3::date + INTERVAL '1 day')
             AND line.line_status IN ('active', 'substituted')
           GROUP BY line.item_name
           ORDER BY SUM(line.quantity) DESC, line.item_name
           LIMIT 10`,
          [outletId, fromDate, toDate],
        ),
        run<{ business_date: string; order_count: string; gross_sales: string }>(
          `SELECT created_at::date::text AS business_date,
                  COUNT(*) AS order_count, COALESCE(SUM(total), 0) AS gross_sales
           FROM delivery_orders
           WHERE outlet_id = $1 AND status = 'delivered'
             AND created_at >= $2::date AND created_at < ($3::date + INTERVAL '1 day')
           GROUP BY created_at::date ORDER BY created_at::date`,
          [outletId, fromDate, toDate],
        ),
      ]);
      return {
        summary: summary.rows[0],
        bestSellers: bestSellers.rows,
        dailySales: dailySales.rows,
      };
    });

    return NextResponse.json({
      success: true,
      from: fromDate,
      to: toDate,
      summary: {
        delivered_orders: Number(report.summary.delivered_orders),
        gross_sales: Number(report.summary.gross_sales),
        declined_orders: Number(report.summary.declined_orders),
        active_orders: Number(report.summary.active_orders),
        average_prep_minutes: report.summary.average_prep_minutes === null
          ? null
          : Number(report.summary.average_prep_minutes),
        average_delivery_minutes: report.summary.average_delivery_minutes === null
          ? null
          : Number(report.summary.average_delivery_minutes),
      },
      best_sellers: report.bestSellers.map((item) => ({
        item_name: item.item_name,
        quantity_sold: Number(item.quantity_sold),
      })),
      daily_sales: report.dailySales.map((day) => ({
        business_date: day.business_date,
        order_count: Number(day.order_count),
        gross_sales: Number(day.gross_sales),
      })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to load delivery analytics.", error);
    return NextResponse.json({ success: false, message: "Delivery analytics could not be loaded." }, { status: 500 });
  }
}
