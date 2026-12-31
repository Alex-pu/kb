"use client";

import { useEffect, useRef, useState } from "react";
import type { Circle, CircleMarker, Map as LeafletMap, Marker } from "leaflet";
import type { Coordinates } from "@/lib/delivery/geo";

interface DeliveryMapProps {
  center: Coordinates;
  selectedPoint?: Coordinates | null;
  riderPoint?: Coordinates | null;
  radiusKm?: number;
  interactive?: boolean;
  onPointChange?: (point: Coordinates) => void;
}

export function DeliveryMap({
  center,
  selectedPoint = null,
  riderPoint = null,
  radiusKm,
  interactive = false,
  onPointChange,
}: DeliveryMapProps) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const selectedMarkerRef = useRef<Marker | null>(null);
  const riderMarkerRef = useRef<CircleMarker | null>(null);
  const radiusCircleRef = useRef<Circle | null>(null);
  const onPointChangeRef = useRef(onPointChange);
  const interactiveRef = useRef(interactive);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    onPointChangeRef.current = onPointChange;
    interactiveRef.current = interactive;
  }, [interactive, onPointChange]);

  useEffect(() => {
    let disposed = false;
    void import("leaflet").then((L) => {
      if (disposed || !elementRef.current) return;
      const map = L.map(elementRef.current, { scrollWheelZoom: false }).setView(
        [center.latitude, center.longitude],
        14,
      );
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19,
      }).addTo(map);
      map.on("click", (event) => {
        if (interactiveRef.current) {
          onPointChangeRef.current?.({
            latitude: event.latlng.lat,
            longitude: event.latlng.lng,
          });
        }
      });
      mapRef.current = map;
      setReady(true);
    });

    return () => {
      disposed = true;
      mapRef.current?.remove();
      mapRef.current = null;
      selectedMarkerRef.current = null;
      riderMarkerRef.current = null;
      radiusCircleRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!ready || !mapRef.current) return;
    void import("leaflet").then((L) => {
      const map = mapRef.current;
      if (!map) return;

      if (selectedPoint) {
        const position: [number, number] = [selectedPoint.latitude, selectedPoint.longitude];
        if (!selectedMarkerRef.current) {
          selectedMarkerRef.current = L.marker(position, {
            draggable: interactive,
            icon: L.divIcon({
              className: "delivery-map-pin",
              html: "<span></span>",
              iconSize: [24, 24],
              iconAnchor: [12, 12],
            }),
          }).addTo(map);
          selectedMarkerRef.current.on("dragend", () => {
            const point = selectedMarkerRef.current?.getLatLng();
            if (point) onPointChangeRef.current?.({ latitude: point.lat, longitude: point.lng });
          });
        } else {
          selectedMarkerRef.current.setLatLng(position);
        }
        if (selectedMarkerRef.current.dragging) {
          if (interactive) selectedMarkerRef.current.dragging.enable();
          else selectedMarkerRef.current.dragging.disable();
        }
      } else if (selectedMarkerRef.current) {
        selectedMarkerRef.current.remove();
        selectedMarkerRef.current = null;
      }

      if (riderPoint) {
        const position: [number, number] = [riderPoint.latitude, riderPoint.longitude];
        if (!riderMarkerRef.current) {
          riderMarkerRef.current = L.circleMarker(position, {
            radius: 9,
            color: "#ffffff",
            weight: 3,
            fillColor: "#16a34a",
            fillOpacity: 1,
          }).addTo(map);
        } else {
          riderMarkerRef.current.setLatLng(position);
        }
      } else if (riderMarkerRef.current) {
        riderMarkerRef.current.remove();
        riderMarkerRef.current = null;
      }

      if (radiusKm !== undefined && radiusKm > 0) {
        if (!radiusCircleRef.current) {
          radiusCircleRef.current = L.circle([center.latitude, center.longitude], {
            radius: radiusKm * 1000,
            color: "#2563eb",
            fillColor: "#3b82f6",
            fillOpacity: 0.06,
            weight: 1,
          }).addTo(map);
        } else {
          radiusCircleRef.current.setLatLng([center.latitude, center.longitude]);
          radiusCircleRef.current.setRadius(radiusKm * 1000);
        }
      } else if (radiusCircleRef.current) {
        radiusCircleRef.current.remove();
        radiusCircleRef.current = null;
      }
    });
  }, [
    center.latitude,
    center.longitude,
    interactive,
    radiusKm,
    ready,
    riderPoint?.latitude,
    riderPoint?.longitude,
    selectedPoint?.latitude,
    selectedPoint?.longitude,
  ]);

  return (
    <div
      ref={elementRef}
      className="h-72 w-full overflow-hidden rounded border border-neutral-200 bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900"
      aria-label={interactive ? "Choose delivery location on map" : "Delivery map"}
    />
  );
}
