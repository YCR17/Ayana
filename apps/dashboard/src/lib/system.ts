"use client";

import { useEffect, useState } from "react";
import { api, apiEnabled } from "./api";

/** What GET /v1/system says: the running edge, the flags it started with and its fixed limits. */
export type SystemInfo = {
  version: string;
  commit: string;
  go: string;
  os: string;
  hostname: string;
  uptime_s: number;
  sites: number;
  services: number;
  https_on: boolean;
  master_key: boolean;
  config: {
    started_at: string;
    http: string;
    https: string;
    admin: string;
    db: string;
    data: string;
    buffer: number;
    acme_email: string;
    trusted_proxies: string[];
    origins: string[];
    geoip_country: boolean;
    geoip_asn: boolean;
    public_ips: string[];
  };
  limits: { connect_s: number; first_byte_s: number; idle_s: number; shutdown_s: number; tunnel_request_s: number };
};

/** Shown only when the dashboard runs without an engine (NEXT_PUBLIC_API_URL unset). */
export const sampleSystem: SystemInfo = {
  version: "sample",
  commit: "",
  go: "go1.26",
  os: "linux/amd64",
  hostname: "edge-01",
  uptime_s: 532800,
  sites: 3,
  services: 4,
  https_on: true,
  master_key: false,
  config: {
    started_at: "",
    http: ":80",
    https: ":443",
    admin: "127.0.0.1:9090",
    db: "/var/lib/ayana/ayana.db",
    data: "/var/lib/ayana/ayana-data",
    buffer: 10000,
    acme_email: "ops@team.example",
    trusted_proxies: ["127.0.0.0/8", "::1"],
    origins: ["http://localhost:3000"],
    geoip_country: false,
    geoip_asn: false,
    public_ips: ["203.0.113.10"],
  },
  limits: { connect_s: 5, first_byte_s: 30, idle_s: 90, shutdown_s: 30, tunnel_request_s: 30 },
};

type State = { data: SystemInfo | null; error: string | null; live: boolean };

/** Reads the running edge once per mount. Without an engine it returns the sample, marked live: false. */
export function useSystem(): State {
  const [s, setS] = useState<State>(() => (apiEnabled ? { data: null, error: null, live: true } : { data: sampleSystem, error: null, live: false }));
  useEffect(() => {
    if (!apiEnabled) return;
    let gone = false;
    api
      .get<SystemInfo>("/v1/system")
      .then((d) => !gone && setS({ data: d, error: null, live: true }))
      .catch((e: Error) => !gone && setS({ data: null, error: e.message, live: true }));
    return () => {
      gone = true;
    };
  }, []);
  return s;
}

/** 532800 → "6 days 4 hours"; under a minute → "a few seconds". */
export function uptime(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (d > 0) return h > 0 ? `${part(d, "day")} ${part(h, "hour")}` : part(d, "day");
  if (h > 0) return m > 0 ? `${part(h, "hour")} ${part(m, "minute")}` : part(h, "hour");
  if (m > 0) return part(m, "minute");
  return "a few seconds";
}
