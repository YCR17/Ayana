import type { TopoEdge, TopoNode } from "./model";
import { SITE_W, stepLabel } from "./model";

/*
  The map as a picture, drawn from what is on it (no screenshot library): an SVG of every
  site, step, destination, group, note and cable, and a PNG made from that SVG.
*/

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SITE_CABLE_Y = 68; // views.tsx: where a site's cables meet its card

type Box = { x: number; y: number; w: number; h: number };

function boxOf(n: TopoNode): Box {
  const w = n.measured?.width ?? (n.type === "site" ? SITE_W : n.type === "target" ? 236 : n.type === "visitors" ? 80 : n.type === "note" ? 220 : 170);
  const h = n.measured?.height ?? (n.type === "site" ? 118 : n.type === "target" ? 50 : n.type === "visitors" ? 100 : n.type === "note" ? 90 : 34);
  const sw = typeof n.style?.width === "number" ? n.style.width : w;
  const sh = typeof n.style?.height === "number" ? n.style.height : h;
  return { x: n.position.x, y: n.position.y, w: sw, h: sh };
}

export function mapSvg(nodes: TopoNode[], edges: TopoEdge[]): string {
  const shown = nodes.filter((n) => n.type !== "popup" && !n.hidden);
  if (!shown.length) return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"></svg>`;
  const boxes = new Map(shown.map((n) => [n.id, boxOf(n)]));
  const xs = [...boxes.values()];
  const pad = 40;
  const minX = Math.min(...xs.map((b) => b.x)) - pad;
  const minY = Math.min(...xs.map((b) => b.y)) - pad;
  const W = Math.max(...xs.map((b) => b.x + b.w)) + pad - minX;
  const H = Math.max(...xs.map((b) => b.y + b.h)) + pad - minY;
  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(W)}" height="${Math.round(H)}" viewBox="${minX} ${minY} ${W} ${H}" font-family="Mona Sans, Segoe UI, Helvetica, Arial, sans-serif">`,
    `<rect x="${minX}" y="${minY}" width="${W}" height="${H}" fill="#ffffff"/>`,
  );

  // Frames first, behind everything.
  for (const n of shown.filter((x) => x.type === "frame")) {
    const b = boxes.get(n.id)!;
    out.push(
      `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="24" fill="#f4f4f2" fill-opacity="0.5" stroke="${n.data.groupId ? "#2f5bea" : "#c9c9c4"}" stroke-opacity="${n.data.groupId ? 0.4 : 1}" stroke-dasharray="5 5"/>`,
      `<text x="${b.x + 20}" y="${b.y + 4}" font-size="12" font-weight="600" fill="${n.data.groupId ? "#2f5bea" : "#55554f"}">${esc(n.data.label ?? "")}</text>`,
    );
  }

  // Cables: from the right side of one box to the left side of the next, as on screen.
  for (const e of edges) {
    const s = boxes.get(e.source);
    const t = boxes.get(e.target);
    if (!s || !t) continue;
    const srcNode = shown.find((n) => n.id === e.source);
    const dstNode = shown.find((n) => n.id === e.target);
    const sx = s.x + s.w;
    const sy = srcNode?.type === "site" ? s.y + SITE_CABLE_Y : srcNode?.type === "visitors" ? s.y + 28 : s.y + s.h / 2;
    const tx = t.x;
    const ty = dstNode?.type === "site" ? t.y + SITE_CABLE_Y : t.y + t.h / 2;
    const dx = Math.max(40, Math.abs(tx - sx) / 2);
    const d = e.data;
    const stroke = d?.trail || d?.hot ? "#2f5bea" : d?.status === "down" ? "#d23a2f" : d?.status === "degraded" ? "#d9902f" : d?.idle ? "#dcdcd8" : "#9c9c96";
    const width = d?.idle ? 1.5 : 1.5 + Math.min(4, Math.sqrt(d?.rps ?? 0) / 5);
    const dash = d?.shadow || d?.status === "down" || d?.status === "offline" ? ` stroke-dasharray="4 5"` : "";
    out.push(`<path d="M${sx},${sy} C${sx + dx},${sy} ${tx - dx},${ty} ${tx},${ty}" fill="none" stroke="${stroke}" stroke-width="${width}"${dash} opacity="${d?.dim ? 0.15 : 1}"/>`);
    if (d?.label && !d.dim) {
      const mx = (sx + tx) / 2;
      const my = (sy + ty) / 2;
      out.push(`<rect x="${mx - d.label.length * 3.2 - 5}" y="${my - 9}" width="${d.label.length * 6.4 + 10}" height="18" rx="9" fill="#ffffff"/>`, `<text x="${mx}" y="${my + 4}" font-size="11" text-anchor="middle" fill="#3a3a36">${esc(d.label)}</text>`);
    }
  }

  // Boxes.
  for (const n of shown) {
    const b = boxes.get(n.id)!;
    const o = n.data.dim ? ` opacity="0.25"` : "";
    if (n.type === "site") {
      const s = n.data.site!;
      out.push(
        `<g${o}><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="16" fill="#ffffff" stroke="#d8d8d3"/>`,
        `<rect x="${b.x + 14}" y="${b.y + 12}" width="32" height="32" rx="8" fill="#141414"/>`,
        `<text x="${b.x + 56}" y="${b.y + 26}" font-size="14" font-weight="600" fill="#141414">${esc(s.host)}</text>`,
        `<text x="${b.x + 56}" y="${b.y + 41}" font-size="11.5" fill="#76766f">${esc(s.access ?? "direct")}</text>`,
        `<line x1="${b.x}" y1="${b.y + SITE_CABLE_Y}" x2="${b.x + b.w}" y2="${b.y + SITE_CABLE_Y}" stroke="#c9c9c4" stroke-width="2"/>`,
      );
      const keys = ["tls", "rate_limit", "geo_ip", "waf", "auth", "cache", "sanitizer"] as const;
      keys.forEach((k, i) => {
        const on = k === "tls" ? s.cert?.mode !== "none" : !!s.pipeline?.[k]?.enabled;
        const cx = b.x + 26 + i * ((b.w - 52) / (keys.length - 1));
        out.push(on ? `<circle cx="${cx}" cy="${b.y + SITE_CABLE_Y}" r="11" fill="#141414"/>` : `<circle cx="${cx}" cy="${b.y + SITE_CABLE_Y}" r="10" fill="#ffffff" stroke="#c9c9c4" stroke-dasharray="3 2"/>`);
      });
      out.push(`<text x="${b.x + 14}" y="${b.y + b.h - 12}" font-size="12" fill="#3a3a36">${(s.stats?.rps ?? 0).toFixed(1)}/s · ${(s.stats?.error_pct ?? 0).toFixed(1)}% errors</text></g>`);
    } else if (n.type === "target") {
      const t = n.data.target!;
      const down = t.health === "down";
      out.push(
        `<g${o}><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="${b.h / 2}" fill="#ffffff" stroke="${down ? "#d23a2f" : "#d8d8d3"}"/>`,
        `<circle cx="${b.x + 24}" cy="${b.y + b.h / 2}" r="18" fill="${down ? "#d23a2f" : t.kind === "service" ? "#141414" : "#f0f0ee"}"/>`,
        `<text x="${b.x + 52}" y="${b.y + b.h / 2 - 2}" font-size="13.5" font-weight="600" fill="${down ? "#d23a2f" : "#141414"}">${esc(t.label)}</text>`,
        `<text x="${b.x + 52}" y="${b.y + b.h / 2 + 13}" font-size="11.5" fill="#76766f">${esc(t.sub)}</text></g>`,
      );
    } else if (n.type === "inner") {
      out.push(
        `<g${o}><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="${b.h / 2}" fill="#ffffff" stroke="#d8d8d3"${n.data.draft ? ` stroke-dasharray="4 4"` : ""}/>`,
        `<text x="${b.x + 14}" y="${b.y + b.h / 2 + 4}" font-size="12.5" font-weight="600" fill="#141414">${esc(innerWord(n))}</text></g>`,
      );
    } else if (n.type === "visitors") {
      out.push(
        `<g${o}><rect x="${b.x + 12}" y="${b.y}" width="56" height="56" rx="16" fill="#141414"/>`,
        `<text x="${b.x + 40}" y="${b.y + 80}" font-size="18" text-anchor="middle" fill="#141414">${(n.data.rps ?? 0).toFixed(0)}</text>`,
        `<text x="${b.x + 40}" y="${b.y + 96}" font-size="11" text-anchor="middle" fill="#76766f">visitors / s</text></g>`,
      );
    } else if (n.type === "note") {
      const lines = (n.data.label ?? "").split("\n").slice(0, 8);
      out.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="12" fill="#fff6d6"/>`);
      lines.forEach((l, i) => out.push(`<text x="${b.x + 12}" y="${b.y + 26 + i * 17}" font-size="13" fill="#141414">${esc(l)}</text>`));
    }
  }
  out.push("</svg>");
  return out.join("\n");
}

function innerWord(n: TopoNode): string {
  return n.data.inner ? stepLabel(n.data.inner) : "";
}

function save(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export function downloadSvg(svg: string, name: string) {
  save(new Blob([svg], { type: "image/svg+xml" }), name);
}

/** The SVG drawn onto a canvas at twice its size, saved as PNG. */
export async function downloadPng(svg: string, name: string) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error("The map could not be drawn"));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.width * 2;
    canvas.height = img.height * 2;
    const ctx = canvas.getContext("2d")!;
    ctx.scale(2, 2);
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
    if (blob) save(blob, name);
  } finally {
    URL.revokeObjectURL(url);
  }
}
