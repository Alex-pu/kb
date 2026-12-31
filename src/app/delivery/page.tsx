"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { DashboardShell } from "@/components/layout/DashboardShell";
import { DeliveryMap } from "@/components/delivery/DeliveryMap";
import { useTenantStore } from "@/lib/store/tenant-store";
import type { DeliveryOrder, DeliverySettings } from "@/lib/types/database";

interface RiderOption {
  id: string;
  full_name: string;
}

interface MenuOption {
  id: string;
  name: string;
  category: string;
  price: number;
  available: boolean;
}

interface AnalyticsReport {
  from: string;
  to: string;
  summary: {
    delivered_orders: number;
    gross_sales: number;
    declined_orders: number;
    active_orders: number;
    average_prep_minutes: number | null;
    average_delivery_minutes: number | null;
  };
  best_sellers: Array<{ item_name: string; quantity_sold: number }>;
  daily_sales: Array<{ business_date: string; order_count: number; gross_sales: number }>;
}

type Tab = "orders" | "analytics" | "settings";

const EMPTY_SETTINGS: DeliverySettings = {
  enabled: false,
  origin_latitude: null,
  origin_longitude: null,
  delivery_radius_km: 4,
  delivery_fee: 0,
  average_rider_speed_kmh: 18,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeliverySettings(value: Record<string, unknown>): value is Record<string, unknown> & DeliverySettings {
  return typeof value.enabled === "boolean" &&
    (value.origin_latitude === null || typeof value.origin_latitude === "number") &&
    (value.origin_longitude === null || typeof value.origin_longitude === "number") &&
    typeof value.delivery_radius_km === "number" &&
    typeof value.delivery_fee === "number" &&
    typeof value.average_rider_speed_kmh === "number";
}

function money(value: number) {
  return new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES", maximumFractionDigits: 0 }).format(value);
}

function statusLabel(status: string) {
  return status.replaceAll("_", " ");
}

export default function DeliveryManagementPage() {
  const { activeOutlet, hasPermission } = useTenantStore();
  const canManage = hasPermission("delivery:manage");
  const [tab, setTab] = useState<Tab>("orders");
  const [orders, setOrders] = useState<DeliveryOrder[]>([]);
  const [riders, setRiders] = useState<RiderOption[]>([]);
  const [menu, setMenu] = useState<MenuOption[]>([]);
  const [settings, setSettings] = useState<DeliverySettings>(EMPTY_SETTINGS);
  const [prepMinutes, setPrepMinutes] = useState<Record<string, string>>({});
  const [declineReasons, setDeclineReasons] = useState<Record<string, string>>({});
  const [riderSelections, setRiderSelections] = useState<Record<string, string>>({});
  const [substitutions, setSubstitutions] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [analytics, setAnalytics] = useState<AnalyticsReport | null>(null);
  const [fromDate, setFromDate] = useState(() => new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10));
  const [toDate, setToDate] = useState(() => new Date().toISOString().slice(0, 10));

  const loadWorkspace = useCallback(async () => {
    if (!activeOutlet?.id) {
      setOrders([]);
      setRiders([]);
      setMenu([]);
      return;
    }
    try {
      const [ordersResponse, settingsResponse, menuResponse] = await Promise.all([
        fetch(`/api/delivery/orders?outlet_id=${encodeURIComponent(activeOutlet.id)}`, { credentials: "include", cache: "no-store" }),
        fetch(`/api/delivery/settings?outlet_id=${encodeURIComponent(activeOutlet.id)}`, { credentials: "include", cache: "no-store" }),
        fetch(`/api/delivery/public/menu?outlet_id=${encodeURIComponent(activeOutlet.id)}`, { cache: "no-store" }),
      ]);
      const [ordersData, settingsData, menuData] = await Promise.all([
        ordersResponse.json() as Promise<unknown>,
        settingsResponse.json() as Promise<unknown>,
        menuResponse.json() as Promise<unknown>,
      ]);
      if (!ordersResponse.ok || !isRecord(ordersData) || ordersData.success !== true || !Array.isArray(ordersData.orders)) {
        throw new Error(isRecord(ordersData) && typeof ordersData.message === "string" ? ordersData.message : "Delivery orders could not be loaded.");
      }
      if (!settingsResponse.ok || !isRecord(settingsData) || settingsData.success !== true ||
          !isRecord(settingsData.settings) || !isDeliverySettings(settingsData.settings)) {
        throw new Error(isRecord(settingsData) && typeof settingsData.message === "string" ? settingsData.message : "Delivery settings could not be loaded.");
      }
      setOrders(ordersData.orders as DeliveryOrder[]);
      setRiders(Array.isArray(settingsData.riders) ? settingsData.riders as RiderOption[] : []);
      if (!settingsDirty) setSettings(settingsData.settings);
      if (menuResponse.ok && isRecord(menuData) && menuData.success === true && Array.isArray(menuData.items)) {
        setMenu(menuData.items as MenuOption[]);
      }
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Delivery data could not be loaded.");
    }
  }, [activeOutlet?.id, settingsDirty]);

  useEffect(() => {
    void loadWorkspace();
    const timer = window.setInterval(() => void loadWorkspace(), 10000);
    return () => window.clearInterval(timer);
  }, [loadWorkspace]);

  const loadAnalytics = useCallback(async () => {
    if (!activeOutlet?.id) return;
    setSaving(true);
    setError(null);
    try {
      const params = new URLSearchParams({ outlet_id: activeOutlet.id, from: fromDate, to: toDate });
      const response = await fetch(`/api/delivery/analytics?${params}`, { credentials: "include", cache: "no-store" });
      const result = await response.json() as unknown;
      if (!response.ok || !isRecord(result) || result.success !== true) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "Delivery analytics could not be loaded.");
      }
      setAnalytics(result as unknown as AnalyticsReport);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Delivery analytics could not be loaded.");
    } finally {
      setSaving(false);
    }
  }, [activeOutlet?.id, fromDate, toDate]);

  useEffect(() => {
    if (tab === "analytics") void loadAnalytics();
  }, [loadAnalytics, tab]);

  const mutateOrder = async (
    order: DeliveryOrder,
    action: "accept" | "decline" | "offer_substitution" | "assign_rider",
    extras: Record<string, unknown> = {},
  ) => {
    if (!activeOutlet?.id) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/delivery/orders", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outlet_id: activeOutlet.id, order_id: order.id, action, ...extras }),
      });
      const result = await response.json() as unknown;
      if (!response.ok || !isRecord(result) || result.success !== true) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "Delivery order could not be updated.");
      }
      setMessage(typeof result.message === "string" ? result.message : "Delivery order updated.");
      await loadWorkspace();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Delivery order could not be updated.");
    } finally {
      setSaving(false);
    }
  };

  const saveSettings = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeOutlet?.id) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/delivery/settings", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outlet_id: activeOutlet.id, ...settings }),
      });
      const result = await response.json() as unknown;
      if (!response.ok || !isRecord(result) || result.success !== true ||
          !isRecord(result.settings) || !isDeliverySettings(result.settings)) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "Delivery settings could not be saved.");
      }
      setSettings(result.settings);
      setSettingsDirty(false);
      setMessage("Delivery settings saved.");
      await loadWorkspace();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Delivery settings could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const setDeviceLocation = () => {
    if (!navigator.geolocation) {
      setError("This browser does not support device location.");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setSettings((current) => ({ ...current, origin_latitude: coords.latitude, origin_longitude: coords.longitude }));
        setSettingsDirty(true);
        setError(null);
      },
      (cause) => setError(`Could not get device location: ${cause.message}`),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  };

  const openOrders = useMemo(() => orders.filter((order) => !["delivered", "declined"].includes(order.status)), [orders]);
  const availableMenu = useMemo(() => menu.filter((item) => item.available), [menu]);
  const origin = settings.origin_latitude !== null && settings.origin_longitude !== null
    ? { latitude: settings.origin_latitude, longitude: settings.origin_longitude }
    : null;

  return (
    <DashboardShell>
      <div className="mx-auto w-full max-w-6xl space-y-5">
        <header className="flex flex-col justify-between gap-3 border-b border-neutral-200 pb-4 dark:border-neutral-800 sm:flex-row sm:items-center">
          <div>
            <h1 className="text-xl font-bold">Home delivery</h1>
            <p className="mt-1 text-sm text-neutral-500">{activeOutlet?.name || "Select an outlet"} · Paid orders, kitchen progress, riders and reporting</p>
          </div>
          <nav className="flex gap-2" aria-label="Delivery sections">
            {([["orders", "Orders"], ["analytics", "Analytics"], ["settings", "Settings"]] as const).map(([key, label]) => (
              <button key={key} type="button" onClick={() => setTab(key)} className={`min-h-10 rounded border px-3 text-sm font-medium ${tab === key ? "border-black bg-black text-white dark:border-white dark:bg-white dark:text-black" : "border-neutral-300 dark:border-neutral-700"}`}>{label}</button>
            ))}
          </nav>
        </header>

        {!canManage && <p role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">You do not have permission to manage delivery.</p>}
        {error && <p role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">{error}</p>}
        {message && <p role="status" className="rounded border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200">{message}</p>}

        {tab === "orders" && (
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">Open orders <span className="text-neutral-500">({openOrders.length})</span></h2>
              <button type="button" onClick={() => void loadWorkspace()} className="min-h-10 rounded border border-neutral-300 px-3 text-sm dark:border-neutral-700">Refresh</button>
            </div>
            {openOrders.length === 0 ? (
              <div className="rounded border border-dashed border-neutral-300 py-12 text-center text-sm text-neutral-500 dark:border-neutral-700">No open delivery orders.</div>
            ) : openOrders.map((order) => (
              <article key={order.id} className="space-y-4 rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
                <header className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="font-bold">{order.order_number} · {order.customer_name}</h3>
                    <p className="text-xs text-neutral-500">{new Intl.DateTimeFormat("en-KE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(order.created_at))} · {order.delivery_distance_km.toFixed(1)} km · {money(order.total)} paid</p>
                    <a className="mt-1 inline-block text-sm underline" href={`tel:${order.customer_phone}`}>{order.customer_phone} · Call customer</a>
                  </div>
                  <span className="rounded-full border border-neutral-300 px-3 py-1 text-xs font-semibold capitalize dark:border-neutral-700">{statusLabel(order.status)}</span>
                </header>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <p className="text-sm font-semibold">Items and preparation notes</p>
                    <ul className="mt-2 space-y-2 text-sm">
                      {order.lines.map((line) => (
                        <li key={line.id} className="rounded bg-neutral-50 p-2 dark:bg-neutral-800">
                          <div>{line.quantity} × {line.item_name} {line.line_status === "substitution_offered" && <span className="text-amber-700">(awaiting customer)</span>}</div>
                          {line.instructions && <div className="text-xs text-neutral-500">Prep: {line.instructions}</div>}
                          {line.line_status === "active" && ["pending_review", "awaiting_substitution"].includes(order.status) && (
                            <div className="mt-2 flex flex-wrap gap-2">
                              <select aria-label={`Alternative for ${line.item_name}`} value={substitutions[`${order.id}:${line.id}`] || ""} onChange={(event) => setSubstitutions((current) => ({ ...current, [`${order.id}:${line.id}`]: event.target.value }))} className="min-h-9 min-w-48 rounded border border-neutral-300 bg-white px-2 text-xs dark:border-neutral-700 dark:bg-neutral-900">
                                <option value="">Choose alternative if sold out</option>
                                {availableMenu.filter((item) => item.id !== line.item_id).map((item) => <option key={item.id} value={item.id}>{item.name} · {money(item.price)}</option>)}
                              </select>
                              <button type="button" disabled={saving || !substitutions[`${order.id}:${line.id}`]} onClick={() => void mutateOrder(order, "offer_substitution", { line_id: line.id, offered_item_id: substitutions[`${order.id}:${line.id}`] })} className="min-h-9 rounded border border-amber-500 px-2 text-xs font-medium disabled:opacity-50">Offer alternative</button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-xs text-neutral-500">{order.delivery_address}{order.apartment_or_landmark ? ` · ${order.apartment_or_landmark}` : ""}</p>
                    <a className="mt-1 inline-block text-xs underline" target="_blank" rel="noreferrer" href={`https://www.openstreetmap.org/?mlat=${order.dropoff_latitude}&mlon=${order.dropoff_longitude}#map=16/${order.dropoff_latitude}/${order.dropoff_longitude}`}>Open drop-off location</a>
                  </div>

                  <div className="space-y-3">
                    {order.status === "pending_review" && (
                      <div className="space-y-2 rounded border border-neutral-200 p-3 dark:border-neutral-700">
                        <label className="block text-xs font-medium">Preparation estimate (minutes)
                          <input type="number" min="1" max="360" value={prepMinutes[order.id] ?? "30"} onChange={(event) => setPrepMinutes((current) => ({ ...current, [order.id]: event.target.value }))} className="mt-1 min-h-10 w-full rounded border border-neutral-300 bg-transparent px-2 text-sm dark:border-neutral-700" />
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <button type="button" disabled={saving} onClick={() => void mutateOrder(order, "accept", { prep_estimate_minutes: Number(prepMinutes[order.id] ?? 30) })} className="min-h-10 rounded bg-emerald-700 px-3 text-sm font-semibold text-white disabled:opacity-50">Accept order</button>
                          <input aria-label="Decline reason" placeholder="Reason to share" value={declineReasons[order.id] || ""} onChange={(event) => setDeclineReasons((current) => ({ ...current, [order.id]: event.target.value }))} className="min-h-10 min-w-40 flex-1 rounded border border-neutral-300 bg-transparent px-2 text-xs dark:border-neutral-700" />
                          <button type="button" disabled={saving || !declineReasons[order.id]?.trim()} onClick={() => void mutateOrder(order, "decline", { reason: declineReasons[order.id] })} className="min-h-10 rounded border border-red-400 px-3 text-sm text-red-700 disabled:opacity-50 dark:text-red-300">Decline</button>
                        </div>
                      </div>
                    )}
                    {["accepted", "preparing", "ready_for_pickup"].includes(order.status) && (
                      <div className="space-y-2 rounded border border-neutral-200 p-3 dark:border-neutral-700">
                        {order.estimated_ready_at && <p className="text-xs">Estimated ready: {new Intl.DateTimeFormat("en-KE", { timeStyle: "short" }).format(new Date(order.estimated_ready_at))}</p>}
                        <label className="block text-xs font-medium">Assign own rider
                          <select value={riderSelections[order.id] ?? order.assigned_rider_id ?? ""} onChange={(event) => setRiderSelections((current) => ({ ...current, [order.id]: event.target.value }))} className="mt-1 min-h-10 w-full rounded border border-neutral-300 bg-transparent px-2 text-sm dark:border-neutral-700">
                            <option value="">Select a rider</option>
                            {riders.map((rider) => <option key={rider.id} value={rider.id}>{rider.full_name}</option>)}
                          </select>
                        </label>
                        <button type="button" disabled={saving || !(riderSelections[order.id] ?? order.assigned_rider_id)} onClick={() => void mutateOrder(order, "assign_rider", { rider_id: riderSelections[order.id] ?? order.assigned_rider_id })} className="min-h-10 rounded border border-neutral-400 px-3 text-sm disabled:opacity-50 dark:border-neutral-600">Save rider assignment</button>
                      </div>
                    )}
                    {order.status === "awaiting_substitution" && <p className="rounded bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">Waiting for the customer to respond. Call them to discuss another alternative if needed.</p>}
                    {order.assigned_rider_name && <p className="text-xs text-neutral-500">Assigned rider: {order.assigned_rider_name}</p>}
                  </div>
                </div>
              </article>
            ))}
          </section>
        )}

        {tab === "settings" && (
          <form onSubmit={saveSettings} className="mx-auto max-w-3xl space-y-5 rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900 sm:p-6">
            <div>
              <h2 className="font-semibold">Delivery area and fees</h2>
              <p className="mt-1 text-sm text-neutral-500">Set the outlet pickup pin, a straight-line service radius, and one flat fee for all deliveries within that radius.</p>
            </div>
            <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
              <input type="checkbox" checked={settings.enabled} onChange={(event) => { setSettings((current) => ({ ...current, enabled: event.target.checked })); setSettingsDirty(true); }} />
              Accept new delivery orders
            </label>
            <div className="grid gap-3 sm:grid-cols-3">
              {([
                ["delivery_radius_km", "Delivery radius (km)", 0.1, 100],
                ["delivery_fee", "Flat delivery fee (KES)", 0, 1000000],
                ["average_rider_speed_kmh", "Average rider speed (km/h)", 1, 100],
              ] as const).map(([field, label, min, max]) => (
                <label key={field} className="text-xs font-medium">{label}
                  <input type="number" required min={min} max={max} step="any" value={settings[field]} onChange={(event) => { setSettings((current) => ({ ...current, [field]: Number(event.target.value) })); setSettingsDirty(true); }} className="mt-1 min-h-10 w-full rounded border border-neutral-300 bg-transparent px-2 text-sm dark:border-neutral-700" />
                </label>
              ))}
            </div>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Pickup / restaurant location</h3>
                  <p className="text-xs text-neutral-500">Use device location at the outlet, then adjust the pin by dragging or clicking.</p>
                </div>
                <button type="button" onClick={setDeviceLocation} className="min-h-10 rounded border border-neutral-300 px-3 text-xs dark:border-neutral-700">Use device location</button>
              </div>
              {origin ? (
                <DeliveryMap
                  center={origin}
                  selectedPoint={origin}
                  radiusKm={settings.delivery_radius_km}
                  interactive
                  onPointChange={(point) => {
                    setSettings((current) => ({ ...current, origin_latitude: point.latitude, origin_longitude: point.longitude }));
                    setSettingsDirty(true);
                  }}
                />
              ) : (
                <p className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">Set the pickup location with the device location button before enabling delivery.</p>
              )}
              {origin && <p className="text-xs text-neutral-500">Pickup coordinates: {origin.latitude.toFixed(6)}, {origin.longitude.toFixed(6)}</p>}
            </div>
            <button type="submit" disabled={saving} className="min-h-11 rounded bg-black px-4 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black">{saving ? "Saving…" : "Save delivery settings"}</button>
          </form>
        )}

        {tab === "analytics" && (
          <section className="space-y-5">
            <form onSubmit={(event) => { event.preventDefault(); void loadAnalytics(); }} className="flex flex-wrap items-end gap-3">
              <label className="text-xs font-medium">From<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} className="mt-1 block min-h-10 rounded border border-neutral-300 bg-white px-2 text-sm dark:border-neutral-700 dark:bg-neutral-900" /></label>
              <label className="text-xs font-medium">To<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} className="mt-1 block min-h-10 rounded border border-neutral-300 bg-white px-2 text-sm dark:border-neutral-700 dark:bg-neutral-900" /></label>
              <button type="submit" disabled={saving} className="min-h-10 rounded bg-black px-4 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black">{saving ? "Loading…" : "Apply dates"}</button>
            </form>
            {analytics && (
              <>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {[
                    ["Delivered orders", analytics.summary.delivered_orders],
                    ["Gross sales", money(analytics.summary.gross_sales)],
                    ["Declined orders", analytics.summary.declined_orders],
                    ["Open orders", analytics.summary.active_orders],
                  ].map(([label, value]) => <div key={label} className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900"><p className="text-xs text-neutral-500">{label}</p><p className="mt-2 text-xl font-bold">{value}</p></div>)}
                </div>
                <div className="grid gap-4 lg:grid-cols-2">
                  <section className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
                    <h2 className="font-semibold">Best sellers by quantity</h2>
                    {analytics.best_sellers.length === 0 ? <p className="mt-3 text-sm text-neutral-500">No completed sales in this date range.</p> : (
                      <ol className="mt-3 space-y-2">{analytics.best_sellers.map((item, index) => <li key={item.item_name} className="flex justify-between border-b border-neutral-100 pb-2 text-sm dark:border-neutral-800"><span>{index + 1}. {item.item_name}</span><strong>{item.quantity_sold}</strong></li>)}</ol>
                    )}
                  </section>
                  <section className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
                    <h2 className="font-semibold">Average time</h2>
                    <p className="mt-3 text-sm">Preparation: <strong>{analytics.summary.average_prep_minutes === null ? "—" : `${analytics.summary.average_prep_minutes.toFixed(0)} min`}</strong></p>
                    <p className="mt-2 text-sm">Rider delivery: <strong>{analytics.summary.average_delivery_minutes === null ? "—" : `${analytics.summary.average_delivery_minutes.toFixed(0)} min`}</strong></p>
                    <p className="mt-2 text-xs text-neutral-500">Only completed orders are included in sales and best-seller figures.</p>
                  </section>
                </div>
                <section className="overflow-hidden rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
                  <h2 className="p-4 font-semibold">Daily delivered sales</h2>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-96 text-left text-sm">
                      <thead className="bg-neutral-100 text-xs dark:bg-neutral-800"><tr><th className="p-3">Date</th><th className="p-3">Orders</th><th className="p-3">Sales</th></tr></thead>
                      <tbody>{analytics.daily_sales.map((day) => <tr key={day.business_date} className="border-t border-neutral-100 dark:border-neutral-800"><td className="p-3">{day.business_date}</td><td className="p-3">{day.order_count}</td><td className="p-3">{money(day.gross_sales)}</td></tr>)}</tbody>
                    </table>
                  </div>
                </section>
              </>
            )}
          </section>
        )}
      </div>
    </DashboardShell>
  );
}
