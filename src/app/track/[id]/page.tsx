"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { DeliveryMap } from "@/components/delivery/DeliveryMap";
import { DeliveryEmbedBridge } from "@/components/delivery/DeliveryEmbedBridge";
import { getDeliveryTrackingToken } from "@/lib/delivery/tracking-token-client";

interface TrackedLine {
  id: string;
  original_item_name: string;
  item_name: string;
  quantity: number;
  instructions: string | null;
  line_status: string;
  offered_item_name: string | null;
  offered_unit_price: number | null;
  substitution_response: string | null;
}

interface TrackedOrder {
  id: string;
  order_number: string;
  customer_name: string;
  delivery_address: string;
  apartment_or_landmark: string | null;
  dropoff_latitude: number;
  dropoff_longitude: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  status: string;
  payment_status: string;
  prep_estimate_minutes: number | null;
  estimated_ready_at: string | null;
  estimated_arrival_at: string | null;
  remaining_distance_km: number | null;
  rider_location: { latitude: number; longitude: number; recorded_at: string } | null;
  lines: TrackedLine[];
  events: Array<{ event_type: string; customer_message: string; created_at: string }>;
  created_at: string;
  updated_at: string;
}

const ORDER_STEPS = [
  ["pending_review", "Restaurant confirmation"],
  ["accepted", "Restaurant confirmed"],
  ["preparing", "Preparing"],
  ["ready_for_pickup", "Ready for pickup"],
  ["picked_up", "Rider on the way"],
  ["arrived", "Rider at your door"],
  ["delivered", "Delivered"],
] as const;

function formatTime(value: string | null) {
  if (!value) return "Not available yet";
  return new Intl.DateTimeFormat("en-KE", { hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

export default function DeliveryTrackingPage() {
  const params = useParams<{ id: string }>();
  const orderId = params.id;
  const [token, setToken] = useState("");
  const [order, setOrder] = useState<TrackedOrder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState(false);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    const stored = getDeliveryTrackingToken(orderId);
    setToken(stored.token);
    setStorageWarning(Boolean(stored.token) && !stored.persistent);
    try {
      const paymentMessage = sessionStorage.getItem(`delivery-payment-message:${orderId}`);
      if (paymentMessage) {
        setMessage(paymentMessage);
        sessionStorage.removeItem(`delivery-payment-message:${orderId}`);
      }
    } catch (storageError) {
      console.warn("The payment status message could not be read from browser storage.", storageError);
    }
  }, [orderId]);

  const loadOrder = useCallback(async () => {
    if (!token) return;
    try {
      const response = await fetch(`/api/delivery/public/orders/${orderId}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const result = await response.json() as { success: boolean; message?: string; order?: TrackedOrder };
      if (!response.ok || !result.success || !result.order) {
        setError(result.message || "Order tracking could not be loaded.");
        return;
      }
      setOrder(result.order);
      setError(null);
    } catch {
      setError("Could not reach the server. Your latest order status may be delayed.");
    }
  }, [orderId, token]);

  useEffect(() => {
    if (!token) return;
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      await loadOrder();
      if (active) timer = window.setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [loadOrder, token]);

  const startPayment = async () => {
    if (!token) return;
    setWorking(true);
    setError(null);
    try {
      const response = await fetch(`/api/delivery/public/orders/${orderId}/payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tracking_token: token }),
      });
      const result = await response.json() as { success: boolean; message?: string };
      if (!response.ok || !result.success) throw new Error(result.message || "M-Pesa prompt could not be started.");
      setMessage(result.message || "M-Pesa prompt sent. Approve it on your phone.");
      await loadOrder();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "M-Pesa prompt could not be started.");
    } finally {
      setWorking(false);
    }
  };

  const answerSubstitution = async (lineId: string, decision: "accept" | "decline") => {
    if (!token) return;
    setWorking(true);
    setError(null);
    try {
      const response = await fetch(`/api/delivery/public/orders/${orderId}/substitution`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tracking_token: token, line_id: lineId, decision }),
      });
      const result = await response.json() as { success: boolean; message?: string };
      if (!response.ok || !result.success) throw new Error(result.message || "Your response could not be saved.");
      setMessage(result.message || "Your response was sent to the restaurant.");
      await loadOrder();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Your response could not be saved.");
    } finally {
      setWorking(false);
    }
  };

  if (!token) {
    return (
      <main className="mx-auto max-w-xl space-y-3 p-6">
        <DeliveryEmbedBridge />
        <h1 className="text-xl font-bold">Order tracking link unavailable</h1>
        <p className="text-sm text-neutral-600 dark:text-neutral-300">Open this page on the device and browser used to place the order. The private tracking key is stored there.</p>
      </main>
    );
  }
  if (!order) {
    return (
      <main className="mx-auto max-w-xl space-y-3 p-6">
        <DeliveryEmbedBridge />
        <h1 className="text-xl font-bold">Loading your order…</h1>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      </main>
    );
  }

  const statusIndex = ORDER_STEPS.findIndex(([status]) => status === order.status);
  const isBeforePayment = order.status === "awaiting_payment";
  const money = (amount: number) => new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES", maximumFractionDigits: 0 }).format(amount);

  return (
    <main className="min-h-screen bg-neutral-50 px-4 py-6 dark:bg-neutral-950 sm:px-6">
      <DeliveryEmbedBridge />
      <div className="mx-auto max-w-3xl space-y-5">
        <header className="flex items-start justify-between gap-4 border-b border-neutral-200 pb-4 dark:border-neutral-800">
          <div>
            <p className="text-xs uppercase tracking-wider text-neutral-500">Home delivery order</p>
            <h1 className="mt-1 text-2xl font-bold">{order.order_number}</h1>
            <p className="mt-1 text-sm text-neutral-500">Updates refresh automatically.</p>
          </div>
          <span className="rounded-full border border-neutral-300 px-3 py-1 text-xs font-semibold capitalize dark:border-neutral-700">{order.status.replaceAll("_", " ")}</span>
        </header>

        {error && <div role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">{error}</div>}
        {message && <div role="status" className="rounded border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-200">{message}</div>}
        {storageWarning && <p role="status" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">Your browser restricts storage in embedded pages. Keep this tab open to continue tracking; refreshing or closing it may lose access to this order.</p>}

        {isBeforePayment ? (
          <section className="space-y-3 rounded border border-amber-300 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/20">
            <h2 className="font-semibold">Complete M-Pesa payment</h2>
            <p className="text-sm">Your order is saved but has not been paid or sent to the restaurant for review.</p>
            <p className="text-sm font-bold">Total: {money(order.total)}</p>
            <button type="button" onClick={startPayment} disabled={working} className="min-h-11 rounded bg-black px-4 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black">
              {working ? "Starting payment…" : "Send M-Pesa prompt"}
            </button>
          </section>
        ) : null}

        {order.payment_status === "paid" && (
          <section className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
            <h2 className="font-semibold">Order progress</h2>
            {order.status === "declined" ? (
              <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">The restaurant declined this order. Contact the restaurant about the payment.</p>
            ) : (
              <ol className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
                {ORDER_STEPS.map(([status, label], index) => {
                  const done = order.status === "delivered" || (statusIndex >= 0 && index <= statusIndex);
                  return (
                    <li key={status} className={`rounded border p-3 text-xs ${done ? "border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/20 dark:text-emerald-200" : "border-neutral-200 text-neutral-500 dark:border-neutral-700"}`}>
                      <span className="block font-semibold">{label}</span>
                      {status === "preparing" && order.estimated_ready_at && <span className="mt-1 block">Estimated ready {formatTime(order.estimated_ready_at)}</span>}
                      {status === "picked_up" && order.estimated_arrival_at && <span className="mt-1 block">Estimated arrival {formatTime(order.estimated_arrival_at)}</span>}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        )}

        {order.lines.map((line) => line.line_status === "substitution_offered" && line.substitution_response === "pending" && (
          <section key={line.id} className="space-y-3 rounded border border-amber-400 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/20">
            <h2 className="font-semibold">Please confirm an item change</h2>
            <p className="text-sm">The restaurant is out of <strong>{line.original_item_name}</strong> and offers <strong>{line.offered_item_name}</strong> ({money(Number(line.offered_unit_price ?? 0))}). The paid order total will not change.</p>
            <div className="flex gap-2">
              <button type="button" disabled={working} onClick={() => void answerSubstitution(line.id, "accept")} className="min-h-10 rounded bg-black px-3 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black">Accept alternative</button>
              <button type="button" disabled={working} onClick={() => void answerSubstitution(line.id, "decline")} className="min-h-10 rounded border border-neutral-400 px-3 text-sm disabled:opacity-50 dark:border-neutral-600">Decline and wait for a call</button>
            </div>
          </section>
        ))}

        {(order.status === "picked_up" || order.status === "arrived") && (
          <section className="space-y-2 rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
            <h2 className="font-semibold">Rider tracking</h2>
            <p className="text-xs text-neutral-500">Location updates while the rider is on this delivery. Arrival time is an estimate based on distance and the configured average speed.</p>
            <DeliveryMap
              center={{ latitude: order.dropoff_latitude, longitude: order.dropoff_longitude }}
              selectedPoint={{ latitude: order.dropoff_latitude, longitude: order.dropoff_longitude }}
              riderPoint={order.rider_location}
            />
            {order.estimated_arrival_at && <p className="text-sm font-medium">Estimated arrival: {formatTime(order.estimated_arrival_at)}{order.remaining_distance_km !== null ? ` · ${order.remaining_distance_km.toFixed(1)} km away` : ""}</p>}
          </section>
        )}

        <section className="grid gap-4 sm:grid-cols-2">
          <div className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
            <h2 className="font-semibold">Delivery address</h2>
            <p className="mt-2 text-sm">{order.delivery_address}</p>
            {order.apartment_or_landmark && <p className="text-sm text-neutral-500">{order.apartment_or_landmark}</p>}
          </div>
          <div className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
            <h2 className="font-semibold">Items</h2>
            <ul className="mt-2 space-y-2 text-sm">
              {order.lines.map((line) => (
                <li key={line.id}>
                  <span>{line.quantity} × {line.item_name}</span>
                  {line.instructions && <span className="block text-xs text-neutral-500">Prep: {line.instructions}</span>}
                  {line.line_status === "substituted" && <span className="block text-xs text-emerald-700">Substitute accepted; charged order total unchanged.</span>}
                </li>
              ))}
            </ul>
            <div className="mt-3 border-t border-neutral-200 pt-2 text-sm dark:border-neutral-700">
              <div className="flex justify-between"><span>Subtotal</span><span>{money(order.subtotal)}</span></div>
              <div className="flex justify-between"><span>Delivery</span><span>{money(order.delivery_fee)}</span></div>
              <div className="mt-1 flex justify-between font-bold"><span>Total paid</span><span>{money(order.total)}</span></div>
            </div>
          </div>
        </section>

        <section className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
          <h2 className="font-semibold">Order updates</h2>
          {order.events.length === 0 ? <p className="mt-2 text-sm text-neutral-500">No updates yet.</p> : (
            <ol className="mt-2 space-y-3">
              {order.events.map((event, index) => (
                <li key={`${event.event_type}-${event.created_at}-${index}`} className="border-l-2 border-neutral-300 pl-3 dark:border-neutral-700">
                  <p className="text-sm">{event.customer_message}</p>
                  <time className="text-xs text-neutral-500">{new Intl.DateTimeFormat("en-KE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(event.created_at))}</time>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </main>
  );
}
