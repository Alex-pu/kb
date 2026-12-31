"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { DashboardShell } from "@/components/layout/DashboardShell";
import { DeliveryMap } from "@/components/delivery/DeliveryMap";
import { useTenantStore } from "@/lib/store/tenant-store";
import type { DeliveryOrder } from "@/lib/types/database";

interface RiderOrder extends Pick<
  DeliveryOrder,
  | "id"
  | "order_number"
  | "customer_name"
  | "customer_phone"
  | "delivery_address"
  | "apartment_or_landmark"
  | "dropoff_latitude"
  | "dropoff_longitude"
  | "delivery_distance_km"
  | "total"
  | "status"
  | "lines"
  | "created_at"
> {}

interface GpsPosition {
  latitude: number;
  longitude: number;
  accuracy: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function money(value: number) {
  return new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES", maximumFractionDigits: 0 }).format(value);
}

export default function RiderPage() {
  const { activeOutlet, hasPermission } = useTenantStore();
  const canRide = hasPermission("delivery:rider");
  const [orders, setOrders] = useState<RiderOrder[]>([]);
  const [loading, setLoading] = useState(false);
  const [savingOrder, setSavingOrder] = useState<string | null>(null);
  const [sharingLocation, setSharingLocation] = useState(false);
  const [gpsStatus, setGpsStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ordersRef = useRef<RiderOrder[]>([]);
  const lastGpsAt = useRef(0);
  const watchId = useRef<number | null>(null);

  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  const loadOrders = useCallback(async () => {
    if (!activeOutlet?.id) {
      setOrders([]);
      return;
    }
    setLoading(true);
    try {
      const response = await fetch(`/api/delivery/rider?outlet_id=${encodeURIComponent(activeOutlet.id)}`, {
        credentials: "include",
        cache: "no-store",
      });
      const result = await response.json() as unknown;
      if (!response.ok || !isRecord(result) || result.success !== true || !Array.isArray(result.orders)) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "Assigned deliveries could not be loaded.");
      }
      setOrders(result.orders as RiderOrder[]);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Assigned deliveries could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [activeOutlet?.id]);

  useEffect(() => {
    void loadOrders();
    const timer = window.setInterval(() => void loadOrders(), 10000);
    return () => window.clearInterval(timer);
  }, [loadOrders]);

  const sendPosition = useCallback(async (position: GpsPosition) => {
    if (!activeOutlet?.id) return;
    const activeOrders = ordersRef.current.filter((order) => order.status === "picked_up" || order.status === "arrived");
    if (activeOrders.length === 0) return;
    const results = await Promise.all(activeOrders.map(async (order) => {
      const response = await fetch("/api/delivery/rider", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outlet_id: activeOutlet.id,
          order_id: order.id,
          action: "location",
          latitude: position.latitude,
          longitude: position.longitude,
          accuracy_m: position.accuracy,
        }),
      });
      const result = await response.json() as unknown;
      if (!response.ok || !isRecord(result) || result.success !== true) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "GPS location could not be shared.");
      }
    }));
    void results;
    setGpsStatus(`Location shared · accuracy approximately ${Math.round(position.accuracy)} m`);
    setError(null);
  }, [activeOutlet?.id]);

  const enableLocation = () => {
    if (!window.isSecureContext) {
      setError("Live GPS sharing requires a secure HTTPS connection.");
      return;
    }
    if (!navigator.geolocation) {
      setError("This browser does not support GPS location.");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        try {
          await sendPosition({ latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy });
          setSharingLocation(true);
          setError(null);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "GPS location could not be shared.");
        }
      },
      (cause) => setError(`Could not get GPS location: ${cause.message}`),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  };

  useEffect(() => {
    const hasActiveDelivery = orders.some((order) => order.status === "picked_up" || order.status === "arrived");
    if (!sharingLocation || !hasActiveDelivery || !navigator.geolocation) {
      if (watchId.current !== null) navigator.geolocation?.clearWatch(watchId.current);
      watchId.current = null;
      if (!hasActiveDelivery) setSharingLocation(false);
      return;
    }

    watchId.current = navigator.geolocation.watchPosition(
      ({ coords }) => {
        const now = Date.now();
        if (now - lastGpsAt.current < 10000) return;
        lastGpsAt.current = now;
        void sendPosition({ latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy })
          .catch((cause) => setError(cause instanceof Error ? cause.message : "GPS location could not be shared."));
      },
      (cause) => setError(`GPS sharing stopped: ${cause.message}`),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );
    return () => {
      if (watchId.current !== null) navigator.geolocation?.clearWatch(watchId.current);
      watchId.current = null;
    };
  }, [orders, sendPosition, sharingLocation]);

  const updateStatus = async (order: RiderOrder, action: "picked_up" | "arrived" | "delivered") => {
    if (!activeOutlet?.id) return;
    setSavingOrder(order.id);
    setError(null);
    try {
      const response = await fetch("/api/delivery/rider", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outlet_id: activeOutlet.id, order_id: order.id, action }),
      });
      const result = await response.json() as unknown;
      if (!response.ok || !isRecord(result) || result.success !== true) {
        throw new Error(isRecord(result) && typeof result.message === "string" ? result.message : "Delivery status could not be updated.");
      }
      setGpsStatus(typeof result.message === "string" ? result.message : "Delivery updated.");
      await loadOrders();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Delivery status could not be updated.");
    } finally {
      setSavingOrder(null);
    }
  };

  return (
    <DashboardShell>
      <div className="mx-auto w-full max-w-5xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 pb-4 dark:border-neutral-800">
          <div>
            <h1 className="text-xl font-bold">My deliveries</h1>
            <p className="mt-1 text-sm text-neutral-500">{activeOutlet?.name || "Select an outlet"} · Assigned orders refresh automatically</p>
          </div>
          <button type="button" onClick={() => void loadOrders()} className="min-h-10 rounded border border-neutral-300 px-3 text-sm dark:border-neutral-700">{loading ? "Refreshing…" : "Refresh"}</button>
        </header>

        {!canRide && <p role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">You do not have rider access for this outlet.</p>}
        {error && <p role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">{error}</p>}
        {gpsStatus && <p role="status" className="rounded border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-200">{gpsStatus}</p>}

        {orders.length === 0 ? (
          <div className="rounded border border-dashed border-neutral-300 py-12 text-center text-sm text-neutral-500 dark:border-neutral-700">No active deliveries are assigned to you.</div>
        ) : (
          <div className="space-y-4">
            {orders.map((order) => {
              const isActive = order.status === "picked_up" || order.status === "arrived";
              const nextAction = order.status === "ready_for_pickup" ? "picked_up"
                : order.status === "picked_up" ? "arrived"
                  : order.status === "arrived" ? "delivered"
                    : null;
              const nextLabel = nextAction === "picked_up" ? "Confirm pickup"
                : nextAction === "arrived" ? "Mark arrived"
                  : nextAction === "delivered" ? "Mark delivered"
                    : null;
              return (
                <article key={order.id} className="space-y-4 rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
                  <header className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 className="font-bold">{order.order_number} · {order.customer_name}</h2>
                      <p className="text-xs capitalize text-neutral-500">{order.status.replaceAll("_", " ")} · {order.delivery_distance_km.toFixed(1)} km · {money(order.total)}</p>
                    </div>
                    <a className="min-h-10 rounded border border-neutral-300 px-3 py-2 text-sm dark:border-neutral-700" href={`tel:${order.customer_phone}`}>Call customer</a>
                  </header>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <p className="text-sm font-semibold">Drop-off</p>
                      <p className="mt-1 text-sm">{order.delivery_address}</p>
                      {order.apartment_or_landmark && <p className="text-sm text-neutral-500">{order.apartment_or_landmark}</p>}
                      <a className="mt-2 inline-block text-sm underline" target="_blank" rel="noreferrer" href={`https://www.openstreetmap.org/?mlat=${order.dropoff_latitude}&mlon=${order.dropoff_longitude}#map=16/${order.dropoff_latitude}/${order.dropoff_longitude}`}>Open location in OpenStreetMap</a>
                      {isActive && (
                        <DeliveryMap
                          center={{ latitude: order.dropoff_latitude, longitude: order.dropoff_longitude }}
                          selectedPoint={{ latitude: order.dropoff_latitude, longitude: order.dropoff_longitude }}
                        />
                      )}
                    </div>
                    <div>
                      <p className="text-sm font-semibold">Order items</p>
                      <ul className="mt-2 space-y-2 text-sm">
                        {order.lines.filter((line) => line.line_status !== "removed").map((line) => (
                          <li key={line.id}>
                            {line.quantity} × {line.item_name}
                            {line.instructions && <span className="block text-xs text-amber-700 dark:text-amber-300">Prep: {line.instructions}</span>}
                          </li>
                        ))}
                      </ul>
                      {isActive && (
                        <div className="mt-4">
                          {sharingLocation ? (
                            <p className="text-xs text-emerald-700 dark:text-emerald-300">GPS sharing is active for this delivery.</p>
                          ) : (
                            <button type="button" onClick={enableLocation} className="min-h-10 rounded border border-blue-500 px-3 text-sm font-medium text-blue-700 dark:text-blue-300">Enable live GPS sharing</button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  {nextAction && nextLabel && (
                    <button type="button" disabled={savingOrder === order.id} onClick={() => void updateStatus(order, nextAction)} className="min-h-11 w-full rounded bg-black px-4 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black">
                      {savingOrder === order.id ? "Updating…" : nextLabel}
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </DashboardShell>
  );
}
