/** The address of the site that takes every host no other site does (pkg/config AnyHost). */
export const ANY_HOST = "*";

/** What people read for a site: its address, or "Other sites" (pkg/config Label). */
export const siteName = (host: string) => (host === ANY_HOST ? "Other sites" : host);

/** What kind of address a site answers on. Mirrors validate.SiteAddress in the engine. */
export type AddressKind = "domain" | "wildcard" | "ip" | "hostport";

const nameRe = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/i;
const ipv4Re = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipv6Re = /^[0-9a-f:]+(%\w+)?$/i;
const portOk = (p: string) => /^\d{1,5}$/.test(p) && Number(p) <= 65535;

const isIp = (h: string) => ipv4Re.test(h) || (h.includes(":") && ipv6Re.test(h));

export function addressKind(raw: string): AddressKind | null {
  const h = raw.trim().toLowerCase();
  if (!h || h.length > 253) return null;
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end < 0 || !isIp(h.slice(1, end))) return null;
    const rest = h.slice(end + 1);
    if (rest === "") return "ip";
    return rest.startsWith(":") && portOk(rest.slice(1)) ? "hostport" : null;
  }
  if (isIp(h)) return "ip";
  const i = h.lastIndexOf(":");
  if (i > 0) {
    const host = h.slice(0, i);
    if (!portOk(h.slice(i + 1))) return null;
    return isIp(host) || (nameRe.test(host) && !host.startsWith("*.")) ? "hostport" : null;
  }
  if (!nameRe.test(h)) return null;
  return h.startsWith("*.") ? "wildcard" : "domain";
}

export const addressWord: Record<AddressKind, string> = {
  domain: "Domain",
  wildcard: "Wildcard",
  ip: "IP address",
  hostport: "Host and port",
};

/** True when the address is a public name that DNS and a certificate can be issued for. */
export const isNamed = (k: AddressKind | null) => k === "domain" || k === "wildcard";

/** A name a public CA could sign: dotted, not an IP, not a LAN name (pkg/config PublicName). */
export function isPublicName(host: string): boolean {
  const bare = host.replace(/^\*\./, "").replace(/:\d+$/, "");
  return isNamed(addressKind(host)) && bare.includes(".") && !/\.(localhost|local|internal|test)$/.test(bare);
}
