import type { TopoNode } from "./model";
import { SITE_W } from "./model";

/*
  The map as a picture. It is a copy of what the map draws on screen (every site, step,
  destination, group, note and cable, with the computed colours, sizes and icons), wrapped in an
  SVG that carries the two fonts, and a PNG made from that SVG. Because it is the map itself that
  is copied, a change to how the map looks changes the picture too; nothing here draws a box.
*/

const PAD = 60;
const FONTS = ["Mona Sans Variable", "Martian Mono Variable"];

type Box = { x: number; y: number; w: number; h: number };

/** Where a node sits on the map, in map coordinates (what React Flow measured, else a guess). */
function boxOf(n: TopoNode): Box {
  const w = n.measured?.width ?? (n.type === "site" ? SITE_W : n.type === "target" ? 236 : n.type === "visitors" ? 80 : n.type === "note" ? 220 : 170);
  const h = n.measured?.height ?? (n.type === "site" ? 118 : n.type === "target" ? 50 : n.type === "visitors" ? 100 : n.type === "note" ? 90 : 34);
  const sw = typeof n.style?.width === "number" ? n.style.width : w;
  const sh = typeof n.style?.height === "number" ? n.style.height : h;
  return { x: n.position.x, y: n.position.y, w: sw, h: sh };
}

/* ---- Styles: what the browser worked out for each element, copied onto its clone ------------- */

/*
  Every property is copied as the browser computed it, with no guess about what is "the default":
  the page resets a lot (Tailwind gives every element a solid border of width 0, headings the size
  of their parent), and the copy has no such reset. Elements that end up with the same set share
  one class, so the file stays small.
*/
const PROPS = [
  "display", "position", "top", "left", "right", "bottom", "width", "height", "min-width", "min-height", "max-width", "max-height", "box-sizing",
  "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  "background-color", "background-image", "background-size", "background-position", "background-repeat",
  "opacity", "box-shadow", "transform", "transform-origin", "z-index", "overflow-x", "overflow-y", "filter", "backdrop-filter", "clip-path", "mix-blend-mode", "appearance",
  "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis", "align-items", "align-self", "align-content", "justify-content", "justify-items", "justify-self",
  "row-gap", "column-gap", "order", "grid-template-columns", "grid-template-rows", "grid-auto-flow", "grid-column-start", "grid-column-end", "grid-row-start", "grid-row-end",
  "color", "font-family", "font-size", "font-weight", "font-stretch", "font-style", "font-variation-settings", "font-feature-settings", "line-height", "letter-spacing",
  "text-align", "text-transform", "text-indent", "text-overflow", "text-decoration-line", "white-space", "word-break", "overflow-wrap", "vertical-align", "visibility",
  "-webkit-line-clamp", "-webkit-box-orient",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset",
];

/** Dropped from the copy: handles and selection boxes (tools, not part of the map), and the popup. */
const SKIP = ".react-flow__handle, .react-flow__nodesselection, .react-flow__selection, .react-flow__edge-interaction, .react-flow__resize-control, .react-flow__node[data-id='popup']";

function copyStyles(src: Element, dst: Element, classes: Map<string, string>) {
  const cs = getComputedStyle(src);
  let css = "animation:none;transition:none;";
  for (const p of PROPS) {
    const v = cs.getPropertyValue(p);
    if (v) css += `${p}:${v};`;
  }
  let name = classes.get(css);
  if (!name) {
    name = `s${classes.size}`;
    classes.set(css, name);
  }
  dst.removeAttribute("style");
  for (const a of Array.from(dst.attributes)) {
    if (a.name === "tabindex" || a.name === "role" || a.name.startsWith("data-") || a.name.startsWith("aria-")) dst.removeAttribute(a.name);
  }
  dst.setAttribute("class", name);
  const sk = src.children;
  const dk = dst.children;
  for (let i = 0; i < sk.length; i++) copyStyles(sk[i], dk[i], classes);
}

/* ---- Fonts: embedded, so the picture looks the same wherever it is opened --------------------- */

const toBase64 = (buf: ArrayBuffer) => {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/** Does a unicode-range (the browser writes it as "U+0-FF, U+131, ...") include the letter A? */
function coversLatin(range: string): boolean {
  for (const m of range.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gi)) {
    const from = parseInt(m[1], 16);
    const to = m[2] ? parseInt(m[2], 16) : from;
    if (from <= 0x41 && 0x41 <= to) return true;
  }
  return false;
}

let fontCache: Promise<string> | null = null;

/** The latin part of Mona Sans and Martian Mono, as @font-face rules with the files inside. */
function fontCss(): Promise<string> {
  fontCache ??= (async () => {
    const out: string[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of Array.from(rules)) {
        if (!(rule instanceof CSSFontFaceRule)) continue;
        const family = rule.style.getPropertyValue("font-family").replace(/["']/g, "").trim();
        const range = rule.style.getPropertyValue("unicode-range");
        if (!FONTS.includes(family) || (range && !coversLatin(range))) continue;
        const url = /url\(["']?([^"')]+\.woff2)["']?\)/.exec(rule.style.getPropertyValue("src"))?.[1];
        if (!url) continue;
        const res = await fetch(new URL(url, sheet.href ?? location.href));
        if (!res.ok) continue;
        const weight = rule.style.getPropertyValue("font-weight") || "400";
        const stretch = rule.style.getPropertyValue("font-stretch") || "100%";
        out.push(`@font-face{font-family:"${family}";font-weight:${weight};font-stretch:${stretch};font-style:normal;src:url(data:font/woff2;base64,${toBase64(await res.arrayBuffer())}) format("woff2");}`);
      }
    }
    return out.join("\n");
  })().catch(() => {
    fontCache = null;
    return "";
  });
  return fontCache;
}

/* ---- The picture ------------------------------------------------------------------------------ */

/**
 * `viewport` is the map's own `.react-flow__viewport` element (every node and cable is in it,
 * whether or not it is on screen); `nodes` say how far the map reaches.
 */
export async function mapSvg(viewport: HTMLElement, nodes: TopoNode[]): Promise<string> {
  const shown = nodes.filter((n) => n.id !== "popup" && n.type !== "popup" && !n.hidden);
  if (!shown.length) return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"></svg>`;
  const boxes = shown.map(boxOf);
  const minX = Math.min(...boxes.map((b) => b.x)) - PAD;
  const minY = Math.min(...boxes.map((b) => b.y)) - PAD;
  const W = Math.ceil(Math.max(...boxes.map((b) => b.x + b.w)) + PAD - minX);
  const H = Math.ceil(Math.max(...boxes.map((b) => b.y + b.h)) + PAD - minY);

  const clone = viewport.cloneNode(true) as HTMLElement;
  // The clone has the same shape as the original, so the two are walked together.
  const classes = new Map<string, string>();
  copyStyles(viewport, clone, classes);
  const all = Array.from(viewport.querySelectorAll("*"));
  const cloned = Array.from(clone.querySelectorAll("*"));
  const gone = new Set(Array.from(viewport.querySelectorAll(SKIP)));
  all.forEach((el, i) => gone.has(el) && cloned[i].remove());
  // Whole map, at its own size: no pan, no zoom.
  clone.setAttribute("style", `position:absolute;left:0;top:0;width:0;height:0;transform:translate(${-minX}px,${-minY}px);transform-origin:0 0;`);

  const holder = document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  holder.setAttribute("style", `position:relative;overflow:hidden;width:${W}px;height:${H}px;background:#ffffff;`);
  holder.appendChild(clone);
  const body = new XMLSerializer().serializeToString(holder);
  const css = [...classes].map(([style, name]) => `.${name}{${style}}`).join("\n");
  const fonts = await fontCss();
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `<style>${fonts}\n${css}</style>`,
    `<foreignObject x="0" y="0" width="${W}" height="${H}">${body}</foreignObject>`,
    `</svg>`,
  ].join("\n");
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
  const img = new Image();
  await new Promise<void>((res, rej) => {
    img.onload = () => res();
    img.onerror = () => rej(new Error("The map could not be drawn"));
    // A data URL, not a blob one: a picture with HTML inside only stays clean to the canvas this way.
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
  // Very large maps are drawn smaller, so the canvas stays within what browsers allow.
  const scale = Math.min(2, 12000 / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0);
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
  if (!blob) throw new Error("The picture could not be saved");
  save(blob, name);
}
