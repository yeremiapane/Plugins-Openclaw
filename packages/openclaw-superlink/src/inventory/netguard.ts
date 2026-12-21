import https from "node:https";
import { lookup } from "node:dns/promises";
import { Readable } from "node:stream";

/**
 * One guard for every address the plugin downloads from or stores on an admin's say-so (model
 * catalog, MCP server, skill source): https only, no credential in the address, and never the
 * machine itself, its network, or a cloud metadata service.
 *
 * Operators who really do run an internal skill server or MCP endpoint set
 * SUPERLINK_ALLOW_PRIVATE_SOURCES=1 on that machine; the default stays closed.
 */

/** True when this machine's owner chose to allow private-network sources. */
export function privateSourcesAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["SUPERLINK_ALLOW_PRIVATE_SOURCES"] === "1";
}

/** An IPv4 or IPv6 literal that is local, private, link-local, shared, reserved or multicast. */
export function isBlockedAddress(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const o = v4.slice(1).map((n) => Number(n));
    if (o.some((n) => n > 255)) return true;
    const a = o[0]!;
    const b = o[1]!;
    const c = o[2]!;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (!host.includes(":")) return false;
  const groups = expandV6(host);
  if (groups === undefined) return true;
  const head = groups[0] ?? "";
  const second = groups[1] ?? "";
  // ::/96 is unspecified, loopback, or an IPv4-compatible address.
  if (groups.slice(0, 6).every((g) => g === "0000")) return true;
  // ::ffff:0:0/96 is an IPv4-mapped address.
  if (groups.slice(0, 5).every((g) => g === "0000") && groups[5] === "ffff") return true;
  if (head === "2002") return true; // 6to4
  if (head === "2001" && second === "0000") return true; // Teredo
  if (head === "2001" && second === "0db8") return true; // documentation
  if (head === "0064" && second === "ff9b") return true; // NAT64, including 64:ff9b:1::/48
  const headN = Number.parseInt(head, 16);
  if (headN >= 0xfe80 && headN <= 0xfeff) return true; // link-local fe80::/10 and site-local fec0::/10
  if (head.startsWith("fc") || head.startsWith("fd") || head.startsWith("ff")) return true;
  return false;
}

/** True when the text is an IPv4 or IPv6 literal, not a name a resolver might return. */
function isIpLiteral(raw: string): boolean {
  const host = (raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "").trim();
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return host.split(".").every((n) => Number(n) <= 255);
  return expandV6(host) !== undefined;
}

/** Expands a compressed IPv6 address to eight hextets, or undefined when it is not IPv6. */
function expandV6(raw: string): string[] | undefined {
  const host = raw.split("%")[0] ?? raw;
  if (!host.includes(":")) return undefined;
  const halves = host.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return undefined;
  const parts = halves.length === 1 ? left : [...left, ...Array(missing).fill("0"), ...right];
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/i.test(p))) return undefined;
  return parts.map((p) => p.padStart(4, "0").toLowerCase());
}

/** A name that is local by convention, whatever it resolves to. */
export function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    host === "" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host === "metadata.google.internal" ||
    (!host.includes(".") && !host.includes(":"))
  );
}

/** https, no credential in the address, and a host that is not local or private (by name or literal). */
export function publicHttpsUrlAllowed(raw: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return false;
  if (privateSourcesAllowed(env)) return u.hostname !== "";
  return !isBlockedHostname(u.hostname) && !isBlockedAddress(u.hostname);
}

export type HostResolver = (host: string) => Promise<string[]>;

/** The system resolver: every address the name maps to. */
export const systemResolve: HostResolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Fetches url over TLS to an address resolve just returned. The name is used
 * only as SNI and the Host header, so a later DNS answer cannot retarget the socket.
 */
export function pinningFetch(url: string, init: { signal?: AbortSignal; headers?: Record<string, string> } | undefined, resolve: HostResolver): Promise<Response> {
  const target = new URL(url);
  if (target.protocol !== "https:") return Promise.reject(new Error("the download address is not allowed"));
  return resolve(target.hostname).then((addresses) => {
    if (addresses.length === 0 || addresses.some((a) => !isIpLiteral(a) || isBlockedAddress(a))) {
      return Promise.reject(new Error("the address points at a private or local network"));
    }
    const ip = addresses[0]!;
    const family = ip.includes(":") ? 6 : 4;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        if (key.toLowerCase() !== "host") headers[key] = value;
      });
    }
    headers["host"] = target.host;
    return new Promise<Response>((ok, fail) => {
      const req = https.request({
        protocol: "https:",
        hostname: target.hostname,
        port: target.port === "" ? 443 : Number(target.port),
        servername: target.hostname,
        method: "GET",
        path: `${target.pathname}${target.search}`,
        headers,
        signal: init?.signal,
        // Connect to the address just resolved. A later DNS answer cannot move the socket.
        lookup: ((_hostname: string, options: unknown, callback?: (err: Error | null, address: string, family: number) => void) => {
          const done = typeof options === "function"
            ? (options as (err: Error | null, address: string, family: number) => void)
            : callback;
          done?.(null, ip, family);
        }) as never,
      }, (incoming) => {
        const out = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (typeof value === "string") out.set(key, value);
          else if (Array.isArray(value)) out.set(key, value.join(", "));
        }
        ok(new Response(Readable.toWeb(incoming) as ReadableStream, { status: incoming.statusCode ?? 0, headers: out }));
      });
      req.on("error", fail);
      req.end();
    });
  });
}

/**
 * Refuse a name that resolves to a blocked address. Download uses pinningFetch, which
 * connects to one of these addresses, so a later DNS answer cannot move that socket.
 */
export async function assertPublicHost(host: string, resolve: HostResolver, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (privateSourcesAllowed(env)) return;
  const bare = host.replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(bare) || bare.includes(":")) return; // a literal: already judged by publicHttpsUrlAllowed
  let addresses: string[];
  try {
    addresses = await resolve(bare);
  } catch {
    throw new Error("the address could not be resolved");
  }
  if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a))) throw new Error("the address points at a private or local network");
}
