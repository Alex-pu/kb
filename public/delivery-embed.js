(() => {
  const script = document.currentScript;
  if (!(script instanceof HTMLScriptElement)) {
    console.error("Kore Bench delivery embed must be loaded from a script element.");
    return;
  }

  const outletId = script.dataset.outletId;
  if (!outletId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(outletId)) {
    console.error("Kore Bench delivery embed requires a valid data-outlet-id.");
    return;
  }

  let appOrigin;
  try {
    const scriptUrl = new URL(script.src, window.location.href);
    const appUrl = new URL(script.dataset.baseUrl || scriptUrl.origin);
    const secureProtocol = appUrl.protocol === "https:" ||
      (appUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(appUrl.hostname));
    if (!secureProtocol || appUrl.pathname !== "/" || appUrl.search || appUrl.hash) {
      throw new Error("The app URL must be a secure origin.");
    }
    appOrigin = appUrl.origin;
  } catch {
    console.error("Kore Bench delivery embed has an invalid app URL.");
    return;
  }

  const initialHeight = Number.parseInt(script.dataset.height || "900", 10);
  const frame = document.createElement("iframe");
  frame.title = "Order for home delivery";
  frame.src = `${appOrigin}/order/${encodeURIComponent(outletId)}?embed=1`;
  frame.loading = "lazy";
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  frame.allow = "geolocation";
  frame.style.width = "100%";
  frame.style.height = `${Number.isFinite(initialHeight) ? Math.min(3000, Math.max(500, initialHeight)) : 900}px`;
  frame.style.border = "0";
  frame.style.display = "block";
  frame.style.background = "transparent";

  window.addEventListener("message", (event) => {
    if (event.origin !== appOrigin || event.source !== frame.contentWindow ||
        typeof event.data !== "object" || event.data === null ||
        event.data.type !== "korebench-delivery:resize" ||
        typeof event.data.height !== "number" || !Number.isFinite(event.data.height)) {
      return;
    }
    frame.style.height = `${Math.min(7000, Math.max(400, Math.ceil(event.data.height)))}px`;
  });

  script.insertAdjacentElement("afterend", frame);
})();
