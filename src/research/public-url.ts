import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";

const TRACKING_PARAMS = new Set(["fbclid", "gclid", "mc_cid", "mc_eid", "ref", "source"]);

const BLOCKED_IPV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_IPV4.addSubnet(network, prefix, "ipv4");
}

const BLOCKED_IPV6 = new BlockList();
for (const [network, prefix] of [
  // Also covers the unspecified address "::" and loopback "::1".
  ["::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const) {
  BLOCKED_IPV6.addSubnet(network, prefix, "ipv6");
}

/** The IPv4 address inside an IPv4-mapped IPv6 one, which must meet the IPv4 rules. */
function mappedIpv4(address: string): string | null {
  const dotted = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted) return dotted[1];

  const hexadecimal = address.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hexadecimal) return null;
  const high = Number.parseInt(hexadecimal[1], 16);
  const low = Number.parseInt(hexadecimal[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

export function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** One spelling per article: no fragment, no tracking parameters, sorted query. */
export function canonicalizeUrl(value: string | URL, baseUrl?: string | URL): string {
  const url = new URL(value, baseUrl);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    const name = key.toLowerCase();
    if (name.startsWith("utm_") || TRACKING_PARAMS.has(name)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.toString();
}

export function assertPublicIpAddress(address: string): void {
  const family = isIP(address);
  if (!family) throw new Error(`DNS returned an invalid address: ${address}`);

  const mapped = family === 6 ? mappedIpv4(address) : null;
  const blocked = family === 4
    ? BLOCKED_IPV4.check(address, "ipv4")
    : mapped
      ? BLOCKED_IPV4.check(mapped, "ipv4")
      : BLOCKED_IPV6.check(address, "ipv6");
  if (blocked) throw new Error(`Private, reserved, or link-local address is not allowed: ${address}`);
}

/** Refuses an address that is not public by its text alone; it does not look the name up in DNS. */
export function assertPublicHttpUrl(value: string | URL): URL {
  const url = value instanceof URL ? value : new URL(value);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  if (url.username || url.password) throw new Error("URL credentials are not allowed");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error(`Private or loopback URL is not allowed: ${hostname}`);
  }
  if (isIP(hostname)) assertPublicIpAddress(hostname);
  return url;
}
