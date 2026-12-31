import type { NextConfig } from "next";

function deliveryEmbedOrigins() {
  const configured = process.env.DELIVERY_EMBED_ALLOWED_ORIGINS?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean) ?? [];

  return configured.map((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`DELIVERY_EMBED_ALLOWED_ORIGINS contains an invalid origin: ${value}`);
    }

    const rootPath = url.pathname === "/" || url.pathname === "";
    const secureProtocol = url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    if (!secureProtocol || !rootPath || url.search || url.hash || url.username || url.password) {
      throw new Error(`Delivery embed origin must be an HTTPS origin without a path: ${value}`);
    }
    return url.origin;
  }).filter((origin, index, origins) => origins.indexOf(origin) === index);
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async headers() {
    const frameAncestors = ["'self'", ...deliveryEmbedOrigins()].join(" ");
    const headers = [
      { key: "Content-Security-Policy", value: `frame-ancestors ${frameAncestors};` },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    ];
    return [
      { source: "/order/:path*", headers },
      { source: "/track/:path*", headers },
    ];
  },
};

export default nextConfig;