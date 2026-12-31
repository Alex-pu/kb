"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { DeliveryMap } from "@/components/delivery/DeliveryMap";
import { DeliveryEmbedBridge } from "@/components/delivery/DeliveryEmbedBridge";
import { distanceBetweenKm, isValidCoordinates } from "@/lib/delivery/geo";
import { saveDeliveryTrackingToken } from "@/lib/delivery/tracking-token-client";

interface MenuItem {
  id: string;
  name: string;
  category: string;
  price: number;
  available: boolean;
}

interface RestaurantInfo {
  property_id: string;
  property_name: string;
  outlet_id: string;
  outlet_name: string;
  currency: string;
  accepting_orders: boolean;
  origin: { latitude: number; longitude: number } | null;
  delivery_radius_km: number;
  delivery_fee: number;
}

interface CartLine {
  item: MenuItem;
  quantity: number;
  instructions: string;
}

interface MenuResponse {
  success: boolean;
  message?: string;
  restaurant?: RestaurantInfo;
  items?: MenuItem[];
}

function trackingToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  bytes.forEach((value) => { binary += String.fromCharCode(value); });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export default function CustomerDeliveryOrderPage() {
  const params = useParams<{ outletId: string }>();
  const router = useRouter();
  const outletId = params.outletId;
  const [restaurant, setRestaurant] = useState<RestaurantInfo | null>(null);
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [cart, setCart] = useState<Record<string, CartLine>>({});
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [address, setAddress] = useState("");
  const [apartment, setApartment] = useState("");
  const [dropoff, setDropoff] = useState<{ latitude: number; longitude: number } | null>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetch(`/api/delivery/public/menu?outlet_id=${encodeURIComponent(outletId)}`, { cache: "no-store" })
      .then(async (response) => {
        const data = await response.json() as MenuResponse;
        if (!response.ok || !data.success || !data.restaurant || !data.items) {
          throw new Error(data.message || "The restaurant menu could not be loaded.");
        }
        if (!active) return;
        setRestaurant(data.restaurant);
        setMenu(data.items);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : "The restaurant menu could not be loaded.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [outletId]);

  const lines = Object.values(cart);
  const subtotal = lines.reduce((sum, line) => sum + line.item.price * line.quantity, 0);
  const total = subtotal + (restaurant?.delivery_fee ?? 0);
  const distance = useMemo(() => {
    if (!restaurant?.origin || !dropoff) return null;
    return distanceBetweenKm(restaurant.origin, dropoff);
  }, [restaurant?.origin, dropoff]);
  const insideRadius = distance !== null && restaurant !== null && distance <= restaurant.delivery_radius_km;
  const money = (amount: number) => new Intl.NumberFormat("en-KE", {
    style: "currency",
    currency: restaurant?.currency || "KES",
    maximumFractionDigits: 0,
  }).format(amount);

  const changeQuantity = (item: MenuItem, change: number) => {
    setCart((current) => {
      const existing = current[item.id];
      const quantity = (existing?.quantity ?? 0) + change;
      if (quantity <= 0) {
        const { [item.id]: _removed, ...remaining } = current;
        return remaining;
      }
      return {
        ...current,
        [item.id]: { item, quantity, instructions: existing?.instructions ?? "" },
      };
    });
  };

  const updateInstructions = (itemId: string, instructions: string) => {
    setCart((current) => ({
      ...current,
      [itemId]: { ...current[itemId], instructions: instructions.slice(0, 500) },
    }));
  };

  const useDeviceLocation = () => {
    if (!navigator.geolocation) {
      setError("This device does not provide browser location. Select your delivery point on the map.");
      return;
    }
    setError(null);
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setDropoff({ latitude: position.coords.latitude, longitude: position.coords.longitude });
        setLocating(false);
      },
      () => {
        setError("We could not access your location. Allow location access or select your point on the map.");
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  };

  const submitOrder = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!restaurant?.accepting_orders || !restaurant.origin) {
      setError("This restaurant is not currently accepting delivery orders.");
      return;
    }
    if (!lines.length || !customerName.trim() || !customerPhone.trim() ||
        !address.trim() || !dropoff || !isValidCoordinates(dropoff) ||
        !termsAccepted || !insideRadius) {
      setError("Complete the required order, contact, address, location, and confirmation fields.");
      return;
    }

    setSubmitting(true);
    setError(null);
    const token = trackingToken();
    const idempotencyKey = crypto.randomUUID();
    try {
      const response = await fetch("/api/delivery/public/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outlet_id: restaurant.outlet_id,
          idempotency_key: idempotencyKey,
          tracking_token: token,
          customer_name: customerName,
          customer_phone: customerPhone,
          delivery_address: address,
          apartment_or_landmark: apartment,
          dropoff_latitude: dropoff.latitude,
          dropoff_longitude: dropoff.longitude,
          terms_accepted: true,
          lines: lines.map((line) => ({
            item_id: line.item.id,
            quantity: line.quantity,
            instructions: line.instructions,
          })),
        }),
      });
      const result = await response.json() as {
        success: boolean;
        message?: string;
        order?: { id: string };
        tracking_token?: string;
      };
      if (!response.ok || !result.success || !result.order || !result.tracking_token) {
        throw new Error(result.message || "The order could not be submitted.");
      }

      saveDeliveryTrackingToken(result.order.id, result.tracking_token);
      let paymentMessage: string | null = null;
      try {
        const paymentResponse = await fetch(`/api/delivery/public/orders/${result.order.id}/payment`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tracking_token: result.tracking_token }),
        });
        const payment = await paymentResponse.json() as { success: boolean; message?: string };
        if (!paymentResponse.ok || !payment.success) {
          paymentMessage = payment.message || "The M-Pesa prompt could not be started. Retry it from your order page.";
        } else {
          paymentMessage = payment.message || "M-Pesa prompt sent. Approve it on your phone.";
        }
      } catch {
        paymentMessage = "The order was saved, but payment status could not be reached. Retry checkout from your order page.";
      }
      if (paymentMessage) {
        try {
          sessionStorage.setItem(`delivery-payment-message:${result.order.id}`, paymentMessage);
        } catch (storageError) {
          console.warn("The payment status message could not be saved in browser storage.", storageError);
        }
      }
      router.push(`/track/${result.order.id}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The order could not be submitted.");
      setSubmitting(false);
    }
  };

  if (loading) {
    return <main className="mx-auto max-w-3xl p-6 text-sm text-neutral-500"><DeliveryEmbedBridge />Loading menu…</main>;
  }
  if (!restaurant) {
    return <main className="mx-auto max-w-3xl p-6"><DeliveryEmbedBridge /><p role="alert" className="text-sm text-red-600">{error || "Restaurant not found."}</p></main>;
  }

  const menuByCategory = menu.reduce<Record<string, MenuItem[]>>((grouped, item) => {
    (grouped[item.category] ??= []).push(item);
    return grouped;
  }, {});

  return (
    <main className="min-h-screen bg-neutral-50 px-4 py-6 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 sm:px-6">
      <DeliveryEmbedBridge />
      <div className="mx-auto max-w-5xl space-y-6">
        <header className="space-y-1 border-b border-neutral-200 pb-4 dark:border-neutral-800">
          <p className="text-xs font-semibold uppercase tracking-wider text-neutral-500">{restaurant.property_name}</p>
          <h1 className="text-2xl font-bold">{restaurant.outlet_name}</h1>
          <p className="text-sm text-neutral-500">Home delivery · {restaurant.delivery_radius_km} km delivery area</p>
        </header>

        {!restaurant.accepting_orders && (
          <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
            This restaurant is not accepting delivery orders right now.
          </div>
        )}
        {error && <div role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">{error}</div>}

        <div className="grid gap-8 lg:grid-cols-[1fr_21rem]">
          <section className="space-y-6">
            {Object.entries(menuByCategory).map(([category, items]) => (
              <div key={category} className="space-y-3">
                <h2 className="border-b border-neutral-200 pb-2 text-lg font-semibold dark:border-neutral-800">{category}</h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  {items.map((item) => {
                    const quantity = cart[item.id]?.quantity ?? 0;
                    return (
                      <article key={item.id} className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <h3 className="font-semibold">{item.name}</h3>
                            <p className="mt-1 text-sm text-neutral-500">{money(item.price)}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => changeQuantity(item, 1)}
                            disabled={!item.available || !restaurant.accepting_orders}
                            className="min-h-10 rounded bg-black px-3 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-black"
                          >
                            {item.available ? (quantity ? `Add · ${quantity}` : "Add") : "Sold out"}
                          </button>
                        </div>
                        {quantity > 0 && (
                          <div className="mt-3 space-y-2 border-t border-neutral-100 pt-3 dark:border-neutral-800">
                            <div className="flex items-center gap-3">
                              <button type="button" aria-label={`Remove one ${item.name}`} onClick={() => changeQuantity(item, -1)} className="h-9 w-9 rounded border border-neutral-300 dark:border-neutral-700">−</button>
                              <span className="text-sm font-semibold">{quantity}</span>
                              <button type="button" aria-label={`Add one ${item.name}`} onClick={() => changeQuantity(item, 1)} disabled={!item.available} className="h-9 w-9 rounded border border-neutral-300 disabled:opacity-40 dark:border-neutral-700">+</button>
                              <span className="ml-auto text-sm font-medium">{money(quantity * item.price)}</span>
                            </div>
                            <label className="block text-xs text-neutral-500">
                              Preparation notes
                              <input
                                value={cart[item.id].instructions}
                                onChange={(event) => updateInstructions(item.id, event.target.value)}
                                placeholder="e.g. well done, no chilli"
                                maxLength={500}
                                className="mt-1 w-full rounded border border-neutral-200 bg-neutral-50 p-2 text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100"
                              />
                            </label>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>
            ))}
            {menu.length === 0 && <p className="rounded border border-neutral-200 p-6 text-sm text-neutral-500 dark:border-neutral-800">No menu items are available right now.</p>}
          </section>

          <aside className="h-fit space-y-4 rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900 lg:sticky lg:top-4">
            <h2 className="text-lg font-bold">Your order</h2>
            {lines.length === 0 ? (
              <p className="text-sm text-neutral-500">Add items from the menu to begin.</p>
            ) : (
              <div className="space-y-2">
                {lines.map((line) => (
                  <div key={line.item.id} className="flex justify-between gap-3 text-sm">
                    <span>{line.quantity} × {line.item.name}</span>
                    <span>{money(line.quantity * line.item.price)}</span>
                  </div>
                ))}
                <div className="border-t border-neutral-200 pt-2 text-sm dark:border-neutral-700">
                  <div className="flex justify-between"><span>Subtotal</span><span>{money(subtotal)}</span></div>
                  <div className="mt-1 flex justify-between"><span>Delivery</span><span>{money(restaurant.delivery_fee)}</span></div>
                  <div className="mt-2 flex justify-between text-base font-bold"><span>Total</span><span>{money(total)}</span></div>
                </div>
              </div>
            )}

            {restaurant.origin && (
              <section className="space-y-2 border-t border-neutral-200 pt-4 dark:border-neutral-800">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Delivery location</h3>
                  <button type="button" onClick={useDeviceLocation} disabled={locating} className="min-h-9 rounded border border-neutral-300 px-2 text-xs font-medium disabled:opacity-50 dark:border-neutral-700">
                    {locating ? "Locating…" : "Use my location"}
                  </button>
                </div>
                <p className="text-xs text-neutral-500">Enter your address, then tap or drag the pin to your apartment/building.</p>
                <DeliveryMap
                  center={restaurant.origin}
                  selectedPoint={dropoff}
                  radiusKm={restaurant.delivery_radius_km}
                  interactive
                  onPointChange={setDropoff}
                />
                {distance !== null && (
                  <p className={`text-xs ${insideRadius ? "text-emerald-700 dark:text-emerald-300" : "text-red-600"}`}>
                    {distance.toFixed(1)} km from restaurant · {insideRadius ? "Within delivery area" : "Outside delivery area"}
                  </p>
                )}
              </section>
            )}

            <form onSubmit={submitOrder} className="space-y-3 border-t border-neutral-200 pt-4 dark:border-neutral-800">
              <h3 className="text-sm font-semibold">Delivery details</h3>
              <input required maxLength={160} value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder="Your name" className="w-full rounded border border-neutral-200 bg-neutral-50 p-2 text-sm dark:border-neutral-700 dark:bg-neutral-800" />
              <input required type="tel" maxLength={30} value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} placeholder="M-Pesa phone number" className="w-full rounded border border-neutral-200 bg-neutral-50 p-2 text-sm dark:border-neutral-700 dark:bg-neutral-800" />
              <textarea required maxLength={500} value={address} onChange={(event) => setAddress(event.target.value)} placeholder="Delivery address / estate / street" rows={2} className="w-full rounded border border-neutral-200 bg-neutral-50 p-2 text-sm dark:border-neutral-700 dark:bg-neutral-800" />
              <input maxLength={240} value={apartment} onChange={(event) => setApartment(event.target.value)} placeholder="Apartment, building, or landmark" className="w-full rounded border border-neutral-200 bg-neutral-50 p-2 text-sm dark:border-neutral-700 dark:bg-neutral-800" />
              <label className="flex items-start gap-2 text-xs leading-relaxed text-neutral-600 dark:text-neutral-300">
                <input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} className="mt-0.5" />
                <span>I understand payment is requested before restaurant confirmation. If an item sells out just after checkout, the restaurant may contact me with a similar-priced alternative.</span>
              </label>
              <button
                type="submit"
                disabled={submitting || !restaurant.accepting_orders || !lines.length || !dropoff || !insideRadius || !termsAccepted}
                className="min-h-12 w-full rounded bg-black px-4 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-black"
              >
                {submitting ? "Submitting order…" : `Pay ${money(total)} with M-Pesa`}
              </button>
            </form>
          </aside>
        </div>
      </div>
    </main>
  );
}
