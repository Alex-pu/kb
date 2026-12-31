"use client";

import { useEffect } from "react";

export function DeliveryEmbedBridge() {
  useEffect(() => {
    if (window.parent === window) return;

    let parentOrigin: string;
    try {
      parentOrigin = new URL(document.referrer).origin;
    } catch {
      return;
    }

    const reportSize = () => {
      const height = Math.min(
        7000,
        Math.max(400, document.documentElement.scrollHeight, document.body.scrollHeight),
      );
      window.parent.postMessage(
        { type: "korebench-delivery:resize", height },
        parentOrigin,
      );
    };

    const observer = new ResizeObserver(reportSize);
    observer.observe(document.documentElement);
    observer.observe(document.body);
    window.addEventListener("load", reportSize);
    reportSize();

    return () => {
      observer.disconnect();
      window.removeEventListener("load", reportSize);
    };
  }, []);

  return null;
}
