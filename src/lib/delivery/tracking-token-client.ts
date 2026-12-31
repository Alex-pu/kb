interface CachedToken {
  token: string;
  persistent: boolean;
}

declare global {
  interface Window {
    __koreBenchDeliveryTrackingTokens?: Map<string, CachedToken>;
  }
}

function tokenCache() {
  window.__koreBenchDeliveryTrackingTokens ??= new Map<string, CachedToken>();
  return window.__koreBenchDeliveryTrackingTokens;
}

export function saveDeliveryTrackingToken(orderId: string, token: string) {
  let persistent = false;
  try {
    localStorage.setItem(`delivery-tracking:${orderId}`, token);
    persistent = true;
  } catch (error) {
    console.warn("Browser storage is unavailable; delivery tracking will only last for this tab.", error);
  }
  tokenCache().set(orderId, { token, persistent });
  return persistent;
}

export function getDeliveryTrackingToken(orderId: string): CachedToken {
  try {
    const stored = localStorage.getItem(`delivery-tracking:${orderId}`);
    if (stored) {
      const cached = { token: stored, persistent: true };
      tokenCache().set(orderId, cached);
      return cached;
    }
  } catch (error) {
    console.warn("Browser storage is unavailable; delivery tracking will only last for this tab.", error);
  }
  return tokenCache().get(orderId) ?? { token: "", persistent: false };
}
