"use client";

import { useEffect, useState } from "react";
import {
  ArrowLeftRight,
  Ban,
  Braces,
  Cable,
  Clock,
  Construction,
  Copy,
  CornerUpRight,
  Database,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  Gauge,
  Globe,
  FolderClosed,
  Heading,
  Hourglass,
  KeyRound,
  LifeBuoy,
  Layers,
  Link2,
  Ticket,
  UserCheck,
  BadgeCheck,
  BellRing,
  Bot,
  Bug,
  ImageDown,
  Webhook,
  Lock,
  Minimize2,
  Network,
  Replace,
  RotateCw,
  Ruler,
  Plus,
  Route,
  Scale,
  Search,
  ShieldCheck,
  ShieldPlus,
  Split,
  ToggleRight,
  Trash2,
  TriangleAlert,
  Unplug,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Link } from "@/lib/nav";
import type { ApiStepState, ApiAuth, ApiDomain, ApiEdge, ApiNode, ApiPipeline, ApiService, BodyRule, MatchOn } from "@/lib/api-types";
import { toUiDomain } from "@/lib/adapt";
import { api, apiEnabled } from "@/lib/api";
import { cn } from "@/lib/format";
import { siteName } from "@/lib/site-address";
import { Choice, ToggleRow } from "@/components/ui/form-bits";
import { HttpsSettings } from "@/components/topology/https-settings";
import { FRONT_CABLE, fedBySite, findStep, frontOf, httpsOn, matchLabel as matchLabelOf, offWays, passCable, ruleName, twoWay, pathsReaching, previewBodyRules, rewriteMiss, rewritePath, stepChoices, stepFamily, stepLabel, type StepChoice, type StepFamily } from "./model";
import { SignedForm, WebhookForm } from "./signed-forms";
import { SwitchTimes } from "./switch-times";
import { StaticForm } from "./static-form";
import { AlertForm, TapForm } from "./observe-forms";
import { CanaryForm } from "./canary-form";

type StepItem = { choice: StepChoice; icon: LucideIcon; word: string; hint: string };

/** Every step you can add, by what it is for. Local tunnels are not here: they are shared targets. */
export const stepGroups: { title: string; items: StepItem[] }[] = [
  {
    title: "Send some requests elsewhere",
    items: [
      { choice: "switch", icon: ToggleRight, word: "Switch", hint: "You pick where traffic goes" },
      { choice: "match_path", icon: Route, word: "Path", hint: "/api to another service" },
      { choice: "match", icon: Filter, word: "Header", hint: "A header or cookie equals a value" },
      { choice: "match_method", icon: ArrowLeftRight, word: "Method", hint: "Writes to one service, reads to another" },
      { choice: "match_query", icon: Search, word: "Query", hint: "?preview=1 to the new version" },
      { choice: "match_ip", icon: Network, word: "Visitor address", hint: "Your office to the beta" },
      { choice: "match_country", icon: Flag, word: "Country", hint: "Visitors from one country" },
      { choice: "match_origin", icon: Cable, word: "Where from", hint: "A tunnel, your local network, this machine" },
      { choice: "match_schedule", icon: Clock, word: "Time of day", hint: "Office hours, a promo window" },
    ],
  },
  // Condition steps are switched off for now: not offered anywhere (panel, palette, menus).
  // Sites that already have one keep it, shown and run as before. To bring it back, put this
  // group back and the Blocks icon in the imports above.
  // {
  //   title: "Run steps only sometimes",
  //   items: [{ choice: "condition", icon: Blocks, word: "Condition", hint: "If it matches, run the steps inside" }],
  // },
  {
    title: "Share the load, stay up",
    items: [
      { choice: "splitter", icon: Split, word: "Split", hint: "Fixed shares: canary, blue-green" },
      { choice: "balance", icon: Scale, word: "Load balance", hint: "Spread over several services" },
      { choice: "failover", icon: LifeBuoy, word: "Failover", hint: "A backup when the main one fails" },
      { choice: "retry", icon: RotateCw, word: "Retry", hint: "Try again, with a time limit" },
      { choice: "mirror", icon: Copy, word: "Shadow copy", hint: "Copy real traffic to a test" },
    ],
  },
  {
    title: "Change the request or answer",
    items: [
      { choice: "rewrite", icon: Replace, word: "Rewrite path", hint: "/api/users becomes /users" },
      { choice: "headers", icon: Heading, word: "Headers", hint: "Set or remove, both ways" },
      { choice: "query", icon: Search, word: "Query", hint: "Set or drop URL parameters" },
      { choice: "body_rewrite", icon: FileCode, word: "Rewrite body", hint: "Find and replace in pages, text or regex" },
    ],
  },
  {
    title: "Guard",
    items: [
      { choice: "https", icon: Lock, word: "HTTPS", hint: "Certificate, redirect from http://, HSTS" },
      { choice: "firewall", icon: ShieldCheck, word: "Firewall", hint: "Stop SQL injection, XSS and the like" },
      { choice: "limit", icon: Gauge, word: "Rate limit", hint: "So many a second per visitor or key" },
      { choice: "login", icon: KeyRound, word: "Login", hint: "People, API keys or a JWT" },
      { choice: "geo", icon: Globe, word: "Countries", hint: "Keep some out, or let only some in" },
      { choice: "allow", icon: Network, word: "Only addresses", hint: "Your office or VPN, nobody else" },
      { choice: "forward_auth", icon: UserCheck, word: "Sign-in server", hint: "Authelia, Authentik or your own" },
      { choice: "client_cert", icon: BadgeCheck, word: "Client certificate", hint: "Only devices you gave one to" },
      { choice: "signed", icon: Ticket, word: "Signed links", hint: "Links that stop working" },
      { choice: "webhook", icon: Webhook, word: "Webhook check", hint: "GitHub, Stripe, Midtrans" },
      { choice: "bot_check", icon: Bot, word: "Bot check", hint: "Scripts must pass a browser check" },
      { choice: "tap", icon: Bug, word: "Tap", hint: "Record requests while you debug" },
      { choice: "alert", icon: BellRing, word: "Alert", hint: "Telegram, Discord or a webhook" },
      { choice: "images", icon: ImageDown, word: "Images", hint: "Smaller pictures: resize and WebP" },
      { choice: "cache", icon: Database, word: "Cache", hint: "Keep answers for a while" },
      { choice: "clean", icon: EyeOff, word: "Clean errors", hint: "Hide stack traces and secrets" },
      { choice: "ban", icon: Ban, word: "Ban", hint: "Decoy paths and repeat offenders, with a cable for the caught" },
      { choice: "body_limit", icon: Ruler, word: "Size limit", hint: "Turn away too-big request bodies" },
      { choice: "waitroom", icon: Hourglass, word: "Waiting room", hint: "At most N at once" },
      { choice: "queue", icon: Layers, word: "Queue", hint: "Spare a slow service: a few at a time" },
      { choice: "maintenance", icon: Construction, word: "Maintenance", hint: "A page, you still get in" },
    ],
  },
  {
    title: "Browsers and speed",
    items: [
      { choice: "cors", icon: Link2, word: "CORS", hint: "Let other sites’ pages call this one" },
      { choice: "secure_headers", icon: ShieldPlus, word: "Secure headers", hint: "Safe defaults on every answer" },
      { choice: "compress", icon: Minimize2, word: "Compress", hint: "Gzip text and JSON answers" },
    ],
  },
  {
    title: "Answer from the edge",
    items: [
      { choice: "static", icon: FolderClosed, word: "Static files", hint: "A website from a folder in Files" },
      { choice: "mock", icon: Braces, word: "Fixed response", hint: "A JSON or text answer" },
      { choice: "redirect", icon: CornerUpRight, word: "Redirect", hint: "Send visitors to a URL" },
      { choice: "chaos", icon: Zap, word: "Fault", hint: "Add delay or errors to test" },
    ],
  },
];
export const stepList: StepItem[] = stepGroups.flatMap((g) => g.items);

/** Each step kind's icon, for the map and the panels. */
export const stepIcon: Record<string, LucideIcon> = {
  https: Lock,
  splitter: Split,
  switch: ToggleRight,
  mirror: Copy,
  chaos: Zap,
  mock: Braces,
  static: FolderClosed,
  redirect: CornerUpRight,
  rewrite: Replace,
  headers: Heading,
  body_rewrite: FileCode,
  failover: LifeBuoy,
  balance: Scale,
  retry: RotateCw,
  limit: Gauge,
  login: KeyRound,
  cache: Database,
  maintenance: Construction,
  waitroom: Hourglass,
  firewall: ShieldCheck,
  geo: Globe,
  clean: EyeOff,
  ban: Ban,
  cors: Link2,
  body_limit: Ruler,
  compress: Minimize2,
  allow: Network,
  query: Search,
  signed: Ticket,
  webhook: Webhook,
  queue: Layers,
  forward_auth: UserCheck,
  client_cert: BadgeCheck,
  tap: Bug,
  alert: BellRing,
  bot_check: Bot,
  images: ImageDown,
};
/** A family's colours: the icon tile, and its name in the key. */
export const familyTone: Record<StepFamily, { tile: string; dot: string; word: string }> = {
  route: { tile: "bg-accent-soft text-accent", dot: "bg-accent", word: "Route" },
  share: { tile: "bg-ok-soft text-ok", dot: "bg-ok", word: "Share" },
  change: { tile: "bg-warn-soft text-warn", dot: "bg-warn", word: "Change" },
  guard: { tile: "bg-ink text-white", dot: "bg-ink", word: "Guard" },
  fault: { tile: "bg-err-soft text-err", dot: "bg-err", word: "Fault" },
  answer: { tile: "bg-surface-2 text-ink-2", dot: "bg-faint", word: "Answer" },
};
const choiceFamily = (c: StepChoice) => stepFamily(stepChoices[c].kind);

export const matchIcon: Record<string, LucideIcon> = { header: Filter, path: Route, method: ArrowLeftRight, query: Search, ip: Network, country: Flag, schedule: Clock, origin: Cable };

/** Every step, grouped. compact: icon and name only (the hint shows on hover), for menus. */
export function StepGrid({ onAdd, compact }: { onAdd: (choice: StepChoice) => void; compact?: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      {stepGroups.map((g) => (
        <div key={g.title}>
          <p className="label px-1 pb-1.5">{g.title}</p>
          <div className="grid grid-cols-2 gap-1">
            {g.items.map((s) => (
              <button
                key={s.choice}
                type="button"
                title={s.hint}
                onClick={() => onAdd(s.choice)}
                className="group/step flex items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface"
              >
                <span className={cn("mt-px grid size-6 shrink-0 place-items-center rounded-md transition-transform group-hover/step:scale-110", familyTone[choiceFamily(s.choice)].tile)}>
                  <s.icon size={13} strokeWidth={1.8} />
                </span>
                <span className="min-w-0">
                  <span className="block text-[13px] leading-6 font-medium">{s.word}</span>
                  {!compact && <span className="block text-[11.5px] leading-tight text-muted">{s.hint}</span>}
                </span>
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ---------------- one route step ---------------- */

const strip = (u?: string) => (u ?? "").replace(/^https?:\/\//, "");

export function nodeName(site: ApiDomain, id: string, services: ApiService[]): string {
  if (id === FRONT_CABLE) return siteName(site.host); // the site card, where every request comes in
  const n = site.routes.nodes.find((x) => x.id === id);
  if (!n) return id;
  switch (n.kind) {
    case "router":
      return siteName(site.host);
    case "upstream":
      return n.service_id ? (services.find((s) => s.id === n.service_id)?.name ?? n.service_id) : strip(n.address).split("/")[0];
    case "tunnel":
      return "Local tunnel";
    default:
      return stepLabel(n);
  }
}

const stepTitle: Record<string, string> = {
  https: "HTTPS",
  splitter: "Traffic split",
  switch: "Switch",
  match: "Match",
  mirror: "Shadow copy",
  chaos: "Fault",
  mock: "Fixed response",
  static: "Static files",
  redirect: "Redirect",
  tunnel: "Local tunnel",
  rewrite: "Rewrite path",
  headers: "Headers",
  body_rewrite: "Rewrite body",
  failover: "Failover",
  balance: "Load balance",
  retry: "Retry",
  limit: "Rate limit",
  login: "Login",
  cache: "Cache",
  maintenance: "Maintenance page",
  waitroom: "Waiting room",
  firewall: "Firewall",
  geo: "Countries",
  clean: "Clean errors",
  ban: "Ban",
  cors: "CORS",
  body_limit: "Size limit",
  compress: "Compress",
  allow: "Only these addresses",
  query: "Query",
  queue: "Queue",
  forward_auth: "Sign-in server",
  client_cert: "Client certificate",
  tap: "Tap",
  alert: "Alert",
  bot_check: "Bot check",
  images: "Images",
  signed: "Signed links",
  webhook: "Webhook check",
  condition: "Condition",
};

/** A text or number field that commits when it loses focus or on Enter. */
function Field({ id, label, value, onCommit, type = "text", unit, readOnly }: { id: string; label: string; value: string | number; onCommit: (v: string) => void; type?: string; unit?: string; readOnly?: boolean }) {
  const [v, setV] = useState(String(value ?? ""));
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type={type}
          className="input flex-1"
          value={v}
          readOnly={readOnly}
          inputMode={type === "number" ? "numeric" : undefined}
          onChange={(e) => setV(e.target.value)}
          onBlur={() => v !== String(value ?? "") && onCommit(v)}
          onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
        />
        {unit && <span className="text-[13px] text-muted">{unit}</span>}
      </div>
    </div>
  );
}

function Slider({ id, label, value, onCommit, readOnly }: { id: string; label: string; value: number; onCommit: (v: number) => void; readOnly?: boolean }) {
  const [v, setV] = useState(value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-3">
        <input
          id={id}
          type="range"
          className="range flex-1"
          min={0}
          max={100}
          step={5}
          value={v}
          disabled={readOnly}
          onChange={(e) => setV(Number(e.target.value))}
          onPointerUp={() => v !== value && onCommit(v)}
          onKeyUp={() => v !== value && onCommit(v)}
        />
        <span className="num w-12 text-right font-medium">{v}%</span>
      </div>
    </div>
  );
}

export function StepPanel({
  site,
  node,
  services,
  readOnly,
  onChange,
  onEdgeWeight,
  onRemove,
  onBack,
  onPromote,
  onSwap,
  onPipeline,
  onNameExit,
}: {
  site: ApiDomain;
  node: ApiNode;
  services: ApiService[];
  readOnly: boolean;
  onChange: (patch: Partial<ApiNode>, what: string) => void;
  onEdgeWeight: (edgeId: string, weight: number) => void;
  onRemove: () => void;
  onBack: () => void;
  /** failover: make this cable the main one */
  onPromote?: (edgeId: string) => void;
  /** a copy or a match further along: swap which of its two cables is which */
  onSwap?: () => void;
  /** the HTTPS step: its settings are the site's own */
  onPipeline?: (pipeline: ApiPipeline, what: string) => void;
  /** a switch's exit given a name, or (empty) its name taken away */
  onNameExit?: (edgeId: string, name: string) => void;
}) {
  const outs = site.routes.edges.filter((e) => e.from === node.id);
  const ins = site.routes.edges.filter((e) => e.to === node.id);
  const mid = site.id !== "loose" && twoWay(site, node);
  const front = site.id !== "loose" && frontOf(site).includes(node.id) && fedBySite(site).has(node.id);
  const where = site.id !== "loose" ? findStep(site, node.id) : undefined;
  const holder = where?.parent;
  // How this step can be off: a check in a rule only on/off; otherwise as the edge does it.
  const ways: ApiStepState[] = where?.part === "match" ? ["pass"] : where?.part === "steps" ? ["pass", "block"] : offWays(site, node);
  const num = (s: string, fallback: number) => (Number.isFinite(Number(s)) && s.trim() !== "" ? Number(s) : fallback);
  const f = `step-${node.id}`;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <button type="button" onClick={onBack} className="link text-[12.5px] text-muted">
          ← {siteName(site.host)}
        </button>
        <p className="label mt-3">Step</p>
        <h2 className="display mt-1 text-[22px]">{stepTitle[node.kind] ?? node.kind}</h2>
        <p className="mt-1 text-[13px] text-muted">
          {holder ? (
            <>
              In {where?.rule ? ruleName(holder, where.rule) : "a rule"} of the condition, {where?.part === "match" ? "as something it checks" : "as something it does"}: drag it to move it, or out onto the map
            </>
          ) : front ? (
            "In front of every route: every request passes it"
          ) : (
            <>From {ins.map((e) => nodeName(site, e.from, services)).join(", ") || "nowhere yet"}</>
          )}
        </p>
      </div>

      {site.id !== "loose" && (
        <Choice
          label="Switch"
          value={node.state ?? ""}
          onChange={(v) => !readOnly && onChange({ state: v || undefined }, v === "pass" ? "switched off (lets traffic through)" : v === "block" ? "switched off (stops traffic)" : "switched on")}
          options={[
            { value: "", label: "On", hint: "Does its work" },
            ...(ways.includes("pass")
              ? [
                  {
                    value: "pass" as const,
                    label: ways.length === 1 ? "Off" : "Off · let through",
                    hint:
                      where?.part === "match"
                        ? "Left out of its rule"
                        : node.kind === "mirror"
                          ? "No copies; visitors aren't affected"
                          : node.kind === "https"
                            ? "Plain HTTP only"
                          : node.kind === "maintenance"
                            ? "No page; traffic goes on"
                            : node.kind === "splitter" || node.kind === "balance"
                              ? "Everything down one cable"
                              : "As if it weren't there",
                  },
                ]
              : []),
            ...(ways.includes("block") ? [{ value: "block" as const, label: ways.length === 1 ? "Off" : "Off · stop", hint: ways.length === 1 && node.kind !== "switch" ? "Gets nothing" : "Requests here get 503" }] : []),
          ]}
        />
      )}

      {site.id !== "loose" && node.state === "pass" && (node.kind === "splitter" || node.kind === "balance") && outs.length > 0 && (
        <Choice
          label="While off, everything goes to"
          value={outs.find((e) => e.id === node.pass_to)?.id ?? passCable(site, node)?.id ?? ""}
          onChange={(v) => !readOnly && onChange({ pass_to: v }, `off: all to ${nodeName(site, outs.find((e) => e.id === v)?.to ?? "", services)}`)}
          options={outs.map((e) => ({ value: e.id, label: nodeName(site, e.to, services), hint: node.kind === "splitter" ? `${e.weight ?? 0}% when on` : "" }))}
        />
      )}

      {node.kind === "switch" &&
        (outs.length === 0 ? (
          <p className="text-[13px] text-muted">No exits yet. Drag from the switch’s dot to a service.</p>
        ) : (
          <div className="flex flex-col gap-4">
            <Choice
              label="All traffic goes to"
              value={outs.some((e) => e.id === node.active) ? node.active! : ""}
              onChange={(v) => !readOnly && onChange({ active: v }, `switch → ${outs.find((e) => e.id === v)?.name || nodeName(site, outs.find((e) => e.id === v)?.to ?? "", services)}`)}
              options={outs.map((e) => ({ value: e.id, label: e.name || nodeName(site, e.to, services), hint: e.name ? nodeName(site, e.to, services) : "" }))}
            />
            {onNameExit &&
              outs.map((e) => <Field key={e.id} id={`${f}-${e.id}`} label={`Name for the exit to ${nodeName(site, e.to, services)}`} value={e.name ?? ""} readOnly={readOnly} onCommit={(v) => onNameExit(e.id, v)} />)}
            <SwitchTimes node={node} exits={outs.map((e) => ({ id: e.id, name: e.name || nodeName(site, e.to, services) }))} readOnly={readOnly} onChange={onChange} />
            <p className="text-[12.5px] text-muted">Traffic moves when you save. Drag from the switch’s last dot to add another exit.</p>
          </div>
        ))}

      {node.kind === "splitter" && (
        <div className="flex flex-col gap-4">
          {outs.length === 0 && <p className="text-[13px] text-muted">No branches yet. Drag from the split’s dot to a service.</p>}
          {outs.length === 2 && (
            <ToggleRow
              label="Canary that ramps by itself"
              hint="More to the new version while it behaves"
              checked={!!node.canary}
              onChange={(v) => !readOnly && onChange({ canary: v ? [...outs].sort((a, b) => (a.weight ?? 0) - (b.weight ?? 0))[0].id : undefined }, `canary ${v ? "on" : "off"}`)}
            />
          )}
          {node.canary && <CanaryForm siteId={site.id} node={node} f={f} exits={outs.map((e) => ({ id: e.id, name: nodeName(site, e.to, services) }))} readOnly={readOnly} onChange={onChange} />}
          {!node.canary && outs.map((e) => (
            <Slider key={e.id + (e.weight ?? 0)} id={`${f}-${e.id}`} label={nodeName(site, e.to, services)} value={e.weight ?? 0} readOnly={readOnly} onCommit={(w) => onEdgeWeight(e.id, w)} />
          ))}
          {!node.canary && outs.length > 0 && <p className="text-[12.5px] text-muted">The other branches share what is left. Drag from the split to add one.</p>}
          <Choice
            label="Keep a visitor on the same branch"
            value={node.sticky_by ?? ""}
            onChange={(v) => !readOnly && onChange({ sticky_by: v || undefined }, v === "ip" ? "split sticks by address" : v === "cookie" ? "split sticks by cookie" : "split no longer sticks")}
            options={[
              { value: "", label: "No", hint: "Every request by chance" },
              { value: "ip", label: "By address", hint: "Same address, same branch" },
              { value: "cookie", label: "By cookie", hint: "Same browser, same branch" },
            ]}
          />
          {node.sticky_by === "cookie" && <p className="text-[12.5px] text-muted">The cookie is signed by the edge and hidden from scripts, so a visitor can’t write or change it to pick a branch: a cookie that doesn’t check out is ignored. The service never sees it.</p>}
          {node.sticky_by === "ip" && <p className="text-[12.5px] text-muted">Goes by the address the edge works out for the visitor; nothing a visitor sends changes it. Visitors behind one shared address land together.</p>}
        </div>
      )}

      {node.kind === "condition" && (
        <>
          <ol className="flex flex-col gap-1.5">
            {(node.rules ?? []).map((r, i) => {
              const out = outs.find((e) => e.branch === r.id);
              return (
                <li key={r.id} className={cn("rounded-xl bg-surface px-3 py-2.5", r.state && "opacity-60")}>
                  <div className="flex items-center gap-2">
                    <span className="num w-4 text-[11.5px] text-muted">{i + 1}</span>
                    <input
                      aria-label="Rule name"
                      className="min-w-0 flex-1 bg-transparent text-[13px] font-semibold outline-none"
                      defaultValue={r.name ?? ""}
                      placeholder={`Rule ${i + 1}`}
                      readOnly={readOnly}
                      onBlur={(e) => e.target.value.trim() !== (r.name ?? "") && onChange({ rules: (node.rules ?? []).map((x) => (x.id === r.id ? { ...x, name: e.target.value.trim() || undefined } : x)) }, "rule renamed")}
                    />
                    {r.state && <span className="text-[11px] text-muted">off</span>}
                  </div>
                  <p className="mt-1 pl-6 text-[12px] text-muted">
                    {r.match.length ? r.match.map((m) => matchLabelOf(m)).join(" and ") : "every request"}
                    {r.steps.length ? ` · then ${r.steps.map((s) => stepLabel(s)).join(", ")}` : ""} → <span className="font-medium text-ink">{out ? nodeName(site, out.to, services) : "nowhere yet"}</span>
                  </p>
                </li>
              );
            })}
            <li className="rounded-xl bg-surface px-3 py-2.5 text-[12.5px]">
              <span className="font-semibold">Otherwise</span> →{" "}
              <span className="font-medium">{(() => {
                const e = outs.find((x) => x.branch === "else");
                return e ? nodeName(site, e.to, services) : "nowhere yet";
              })()}</span>
            </li>
          </ol>
          <p className="text-[12.5px] text-muted">
            Rules are tried top to bottom: a request takes the first one whose checks all match, runs its steps, and leaves down that rule&apos;s cable. Drag match steps (path, header, country…) into a rule to check them, other steps to run them; drag from a rule&apos;s dot on the map to give it its cable.
          </p>
        </>
      )}

      {node.kind === "https" &&
        (site.id === "loose" || !onPipeline ? (
          <p className="text-[13px] text-muted">Cable it in front of a site to give that site HTTPS.</p>
        ) : (
          <HttpsSettings
            siteId={site.id}
            tunnel={site.access === "tunnel"}
            tls={toUiDomain(site, services).pipeline.tls}
            off={!httpsOn(site)}
            readOnly={readOnly}
            onChange={(patch, what) => onPipeline({ ...site.pipeline, tls: { ...site.pipeline.tls, ...patch } }, what)}
          />
        ))}

      {node.kind === "match" && (
        <MatchForm
          key={node.match_on ?? "header"}
          node={node}
          f={f}
          readOnly={readOnly}
          onChange={onChange}
          to={(() => {
            const yes = outs.find((e) => !e.branch);
            return yes ? nodeName(site, yes.to, services) : undefined;
          })()}
          mid={mid ? { else: (() => { const no = outs.find((e) => e.branch === "else"); return no ? nodeName(site, no.to, services) : undefined; })(), onSwap: readOnly ? undefined : onSwap } : undefined}
        />
      )}

      {node.kind !== "match" && node.kind in moreForms && (
        <StepForm site={site.id === "loose" ? undefined : site} node={node} f={f} readOnly={readOnly} onChange={onChange} outs={outs.map((e) => ({ id: e.id, name: nodeName(site, e.to, services) }))} onPromote={onPromote} />
      )}

      {node.kind === "mirror" && (
        <>
          <Slider id={`${f}-r`} label="Copy this share of requests" value={node.sample_rate_pct ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ sample_rate_pct: v }, `copy ${v}%`)} />
          {mid ? (
            // Further along a route: two cables, the copy and the way on.
            (() => {
              const copy = outs.find((e) => e.branch === "copy");
              const on = outs.find((e) => !e.branch);
              return (
                <>
                  <BranchRows
                    rows={[
                      { word: "Then on to", name: on ? nodeName(site, on.to, services) : undefined, hint: "drag from the step’s ON dot to where requests go next" },
                      { word: "Copy to", name: copy ? nodeName(site, copy.to, services) : undefined, hint: "drag from the step’s COPY dot to a service, an address or a local tunnel", dashed: true },
                    ]}
                    onSwap={readOnly || !copy || !on ? undefined : onSwap}
                  />
                  <p className="text-[12.5px] text-muted">Every request goes on as usual; a copy of it is sent too, and its answer is thrown away.</p>
                </>
              );
            })()
          ) : outs[0] ? (
            <p className="text-[12.5px] text-muted">Copies go to {nodeName(site, outs[0].to, services)}. Visitors never see their answers.</p>
          ) : (
            <p className="text-[12.5px] text-warn">Not copying anywhere yet. Drag from this step’s dot to a service, an address or a local tunnel.</p>
          )}
        </>
      )}

      {node.kind === "chaos" && (
        <>
          <Field id={`${f}-l`} label="Extra delay" type="number" unit="ms" value={node.latency_ms ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ latency_ms: num(v, 0) }, `fault delay ${v} ms`)} />
          <Slider id={`${f}-e`} label="Fail this share of requests" value={node.error_rate_pct ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ error_rate_pct: v }, `fault errors ${v}%`)} />
          <Field id={`${f}-s`} label="Failing answer" type="number" value={node.error_status ?? 503} readOnly={readOnly} onCommit={(v) => onChange({ error_status: num(v, 503) }, `fault status ${v}`)} />
        </>
      )}

      {node.kind === "mock" && (
        <>
          <Field id={`${f}-st`} label="Status" type="number" value={node.mock_status ?? 200} readOnly={readOnly} onCommit={(v) => onChange({ mock_status: num(v, 200) }, `fixed response ${v}`)} />
          <Field id={`${f}-ct`} label="Content type" value={node.mock_content_type ?? "application/json"} readOnly={readOnly} onCommit={(v) => onChange({ mock_content_type: v }, "fixed response type")} />
          <BodyField id={`${f}-b`} value={node.mock_body ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ mock_body: v }, "fixed response body")} />
        </>
      )}

      {node.kind === "redirect" && (
        <>
          <Field id={`${f}-u`} label="Send visitors to" value={node.redirect_url ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ redirect_url: v.trim() }, `redirect to ${v.trim()}`)} />
          <Choice
            label="Kind"
            value={node.redirect_code ?? 301}
            onChange={(v) => !readOnly && onChange({ redirect_code: v }, `redirect ${v}`)}
            options={[
              { value: 301, label: "301", hint: "Moved for good" },
              { value: 302, label: "302", hint: "For now" },
              { value: 307, label: "307", hint: "Keep method" },
              { value: 308, label: "308", hint: "Both" },
            ]}
          />
          <ToggleRow label="Keep the path" hint="/shop/cart → new-site/shop/cart" checked={!!node.keep_path} onChange={(v) => !readOnly && onChange({ keep_path: v }, `redirect keeps path ${v ? "on" : "off"}`)} />
        </>
      )}

      {node.kind === "static" && <StaticForm node={node} f={f} readOnly={readOnly} onChange={onChange} />}

      {node.kind === "tunnel" && <TunnelForm site={site} node={node} readOnly={readOnly} onChange={onChange} f={f} />}

      {!readOnly && (
        <button type="button" className="btn btn--danger self-start" onClick={onRemove}>
          <Trash2 size={15} /> Remove step
        </button>
      )}
    </div>
  );
}

/* ---------------- the editors for matches and the newer steps ---------------- */

type Patch = (patch: Partial<ApiNode>, what: string) => void;

const lines = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** A list typed one per line (or comma separated), committed when it loses focus. */
function LinesField({ id, label, value, onCommit, readOnly, placeholder, rows = 3 }: { id: string; label: string; value: string[]; onCommit: (v: string[]) => void; readOnly?: boolean; placeholder?: string; rows?: number }) {
  const [v, setV] = useState(value.join("\n"));
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={rows}
        className="input h-auto resize-none py-2 font-mono text-[12.5px]"
        value={v}
        readOnly={readOnly}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => lines(v).join("\n") !== value.join("\n") && onCommit(lines(v))}
      />
    </div>
  );
}

/** Header pairs, one "Name: value" per line. */
function PairsField({ id, label, value, onCommit, readOnly, placeholder }: { id: string; label: string; value: Record<string, string>; onCommit: (v: Record<string, string>) => void; readOnly?: boolean; placeholder?: string }) {
  const text = (m: Record<string, string>) =>
    Object.entries(m)
      .map(([k, x]) => `${k}: ${x}`)
      .join("\n");
  const [v, setV] = useState(text(value));
  const parse = (s: string) => {
    const out: Record<string, string> = {};
    for (const l of s.split("\n")) {
      const i = l.indexOf(":");
      if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
    return out;
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={3}
        className="input h-auto resize-none py-2 font-mono text-[12.5px]"
        value={v}
        readOnly={readOnly}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => text(parse(v)) !== text(value) && onCommit(parse(v))}
      />
    </div>
  );
}

/** Small toggles in a row: methods, days. */
function Chips<T extends string | number>({ label, options, value, onChange, readOnly }: { label: string; options: { value: T; label: string }[]; value: T[]; onChange: (v: T[]) => void; readOnly?: boolean }) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <button
              key={String(o.value)}
              type="button"
              aria-pressed={on}
              disabled={readOnly}
              onClick={() => onChange(on ? value.filter((x) => x !== o.value) : [...value, o.value])}
              className={cn("h-8 rounded-full px-3 text-[12.5px] font-medium transition-colors", on ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2")}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const matchKinds: { value: MatchOn; label: string; choice: StepChoice }[] = [
  { value: "path", label: "Path", choice: "match_path" },
  { value: "header", label: "Header", choice: "match" },
  { value: "method", label: "Method", choice: "match_method" },
  { value: "query", label: "Query", choice: "match_query" },
  { value: "ip", label: "Address", choice: "match_ip" },
  { value: "country", label: "Country", choice: "match_country" },
  { value: "origin", label: "Where from", choice: "match_origin" },
  { value: "schedule", label: "Time", choice: "match_schedule" },
];

/** The two cables of a copy or a match further along a route, and a way to swap them. */
function BranchRows({ rows, onSwap }: { rows: { word: string; name?: string; hint: string; dashed?: boolean }[]; onSwap?: () => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r) => (
        <div key={r.word} className="flex items-center gap-3 rounded-xl bg-surface px-3 py-2">
          <svg width="22" height="8" aria-hidden className="shrink-0">
            <path d="M1 4H21" stroke="#9c9c96" strokeWidth="2" strokeDasharray={r.dashed ? "4 4" : undefined} strokeLinecap="round" />
          </svg>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] text-muted">{r.word}</span>
            {r.name ? <span className="block truncate text-[13px] font-medium">{r.name}</span> : <span className="block text-[12px] text-warn">nothing yet: {r.hint}</span>}
          </span>
        </div>
      ))}
      {onSwap && (
        <button type="button" className="btn btn--quiet btn--sm self-start" onClick={onSwap}>
          <ArrowLeftRight size={14} /> Swap the two cables
        </button>
      )}
    </div>
  );
}

function MatchForm({
  node,
  f,
  readOnly,
  onChange,
  to,
  mid,
  condition,
}: {
  node: ApiNode;
  f: string;
  readOnly: boolean;
  onChange: Patch;
  to?: string;
  mid?: { else?: string; onSwap?: () => void };
  /** a condition compares the same things; what follows is its own */
  condition?: boolean;
}) {
  const on = node.match_on ?? "header";
  const set = (patch: Partial<ApiNode>, what: string) => onChange(patch, what);
  return (
    <>
      <div className="field">
        <span className="field-label">Compare</span>
        <div className="seg flex-wrap" role="group" aria-label="What this match compares">
          {matchKinds.map((m) => (
            <button
              key={m.value}
              type="button"
              aria-pressed={on === m.value}
              disabled={readOnly}
              onClick={() => on !== m.value && set({ days: undefined, time_from: undefined, time_to: undefined, tz: undefined, conn_from: undefined, tunnel_from: undefined, ...stepChoices[m.choice].props }, `match on ${m.label.toLowerCase()}`)}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {on === "header" && (
        <>
          <Field id={`${f}-h`} label="Header or cookie" value={node.header ?? ""} readOnly={readOnly} onCommit={(v) => set({ header: v.trim() }, `match on ${v.trim()}`)} />
          <Field id={`${f}-v`} label="Equals" value={node.value ?? ""} readOnly={readOnly} onCommit={(v) => set({ value: v }, `match value ${v}`)} />
        </>
      )}
      {on === "path" && (
        <LinesField
          id={`${f}-p`}
          label="Paths"
          value={lines(node.value ?? "")}
          readOnly={readOnly}
          placeholder={"/api\n/v2*"}
          onCommit={(v) => set({ value: v.join(",") }, `match paths ${v.join(", ")}`)}
        />
      )}
      {on === "path" && <p className="-mt-3 text-[12.5px] text-muted">/api covers /api and everything under it, not /apis. End with * for any path that starts so.</p>}
      {on === "method" && (
        <Chips
          label="Methods"
          readOnly={readOnly}
          value={lines(node.value ?? "").map((x) => x.toUpperCase())}
          options={["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((m) => ({ value: m, label: m }))}
          onChange={(v) => set({ value: v.join(",") }, `match methods ${v.join(", ")}`)}
        />
      )}
      {on === "query" && (
        <>
          <Field id={`${f}-q`} label="Query parameter" value={node.header ?? ""} readOnly={readOnly} onCommit={(v) => set({ header: v.trim() }, `match ?${v.trim()}`)} />
          <Field id={`${f}-qv`} label="Equals (empty: any value)" value={node.value ?? ""} readOnly={readOnly} onCommit={(v) => set({ value: v }, `match ?${node.header}=${v}`)} />
        </>
      )}
      {on === "ip" && (
        <LinesField
          id={`${f}-ip`}
          label="Visitor addresses and ranges"
          value={lines(node.value ?? "")}
          readOnly={readOnly}
          placeholder={"203.0.113.7\n10.0.0.0/8"}
          onCommit={(v) => set({ value: v.join(",") }, `match addresses ${v.join(", ")}`)}
        />
      )}
      {on === "country" && (
        <LinesField
          id={`${f}-c`}
          label="Countries (two-letter codes)"
          value={lines(node.value ?? "")}
          readOnly={readOnly}
          rows={2}
          placeholder={"ID\nSG"}
          onCommit={(v) => set({ value: v.map((x) => x.toUpperCase()).join(",") }, `match countries ${v.join(", ")}`)}
        />
      )}
      {on === "country" && <p className="-mt-3 text-[12.5px] text-muted">The country comes from Cloudflare, or from the GeoIP file when the edge has one.</p>}
      {on === "origin" && (
        <>
          <Chips
            label="Comes from"
            readOnly={readOnly}
            value={lines(node.value ?? "").map((x) => x.toLowerCase())}
            options={[
              { value: "tunnel", label: "A tunnel or proxy" },
              { value: "lan", label: "Local network" },
              { value: "local", label: "This machine" },
              { value: "internet", label: "The internet, directly" },
              { value: "address", label: "From specific addresses" },
            ]}
            // Leaving a kind out also drops the addresses that went with it.
            onChange={(v) =>
              set(
                { value: v.join(","), ...(v.includes("tunnel") ? {} : { tunnel_from: undefined }), ...(v.includes("address") ? {} : { conn_from: undefined }) },
                `match comes from ${v.join(", ") || "nothing"}`,
              )
            }
          />
          {lines(node.value ?? "")
            .map((x) => x.toLowerCase())
            .includes("tunnel") && (
            <>
              <LinesField
                id={`${f}-tf`}
                label="The tunnel must connect from (optional)"
                rows={2}
                value={node.tunnel_from ?? []}
                readOnly={readOnly}
                placeholder={"10.0.1.0/24\n172.18.0.5"}
                onCommit={(v) => set({ tunnel_from: v.length ? v : undefined }, "match: where the tunnel connects from")}
              />
              <p className="-mt-3 text-[12.5px] text-muted">
                Empty: any trusted proxy that sends the visitor’s address counts, and so does anyone on a private network who writes those headers themselves. With addresses: a request counts as coming through the tunnel only if it also connects from one of them.
              </p>
            </>
          )}
          {lines(node.value ?? "")
            .map((x) => x.toLowerCase())
            .includes("address") && (
            <>
              <LinesField
                id={`${f}-cf`}
                label="Addresses it connects from"
                rows={2}
                value={node.conn_from ?? []}
                readOnly={readOnly}
                placeholder={"10.0.1.0/24\n192.168.1.5"}
                onCommit={(v) => set({ conn_from: v.length ? v : undefined }, "match: connection addresses")}
              />
              <p className="-mt-3 text-[12.5px] text-muted">A request matches when the machine that connects is one of these addresses or ranges, whatever the request says about itself. Use it for a machine or a network you know.</p>
            </>
          )}
        </>
      )}
      {on === "schedule" && (
        <>
          <Chips
            label="Days (none: every day)"
            readOnly={readOnly}
            value={node.days ?? []}
            options={["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, i) => ({ value: i, label: d }))}
            onChange={(v) => set({ days: [...v].sort() }, "match days")}
          />
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-from`} label="From" type="time" value={node.time_from ?? ""} readOnly={readOnly} onCommit={(v) => set({ time_from: v }, `match from ${v}`)} />
            <Field id={`${f}-to`} label="Until" type="time" value={node.time_to ?? ""} readOnly={readOnly} onCommit={(v) => set({ time_to: v }, `match until ${v}`)} />
          </div>
          <Field id={`${f}-tz`} label="Time zone" value={node.tz ?? ""} readOnly={readOnly} onCommit={(v) => set({ tz: v.trim() }, `match time zone ${v.trim()}`)} />
        </>
      )}

      {condition ? null : mid ? (
        <>
          <BranchRows
            rows={[
              { word: "If it matches", name: to, hint: "drag from the step’s YES dot to where matching requests go" },
              { word: "Otherwise", name: mid.else, hint: "drag from the step’s ELSE dot to where the rest go" },
            ]}
            onSwap={to && mid.else ? mid.onSwap : undefined}
          />
          <p className="text-[12.5px] text-muted">Decided here, further along the route. Each dot has its own cable: drawing a new one from a dot replaces the cable it had. Until both are there, every request takes the one there is.</p>
        </>
      ) : (
        <p className="text-[12.5px] text-muted">
          Requests that match go to <span className="font-medium text-ink">{to ?? "nothing yet"}</span>; the rest take the everyday route. Matches are tried top to bottom, the first one wins.
        </p>
      )}
    </>
  );
}

type Banned = { node: string; ip: string; reason: string; since: string; until: string; hits: number };

const leftText = (until: string) => {
  const s = Math.max(0, Math.round((new Date(until).getTime() - Date.now()) / 1000));
  return s >= 3600 ? `${Math.round(s / 3600)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
};

/** Who this ban step keeps off right now, with a way to let one off. Quiet when nobody is. */
function BansList({ siteId, stepId }: { siteId: string; stepId: string }) {
  const [list, setList] = useState<Banned[] | null>(null);
  const [busy, setBusy] = useState("");
  useEffect(() => {
    if (!apiEnabled) return;
    let stop = false;
    const pull = () =>
      api
        .get<Banned[]>(`/v1/domains/${siteId}/bans`)
        .then((l) => !stop && setList(l.filter((b) => b.node === stepId)))
        .catch(() => {});
    void pull();
    const t = setInterval(pull, 5000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [siteId, stepId]);
  if (!list?.length) return <p className="text-[12.5px] text-muted">Nobody is banned right now.</p>;
  return (
    <div className="flex flex-col gap-1">
      <p className="label">Kept off now · {list.length}</p>
      <ul className="flex flex-col gap-1">
        {list.slice(0, 20).map((b) => (
          <li key={b.ip} className="flex items-center gap-2 rounded-xl bg-surface px-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="num block truncate text-[13px] font-medium">{b.ip}</span>
              <span className="block truncate text-[11.5px] text-muted" title={b.reason}>
                {b.reason} · {b.hits} {b.hits === 1 ? "request" : "requests"} · {leftText(b.until)} left
              </span>
            </span>
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              aria-busy={busy === b.ip}
              disabled={busy === b.ip}
              onClick={() => {
                setBusy(b.ip);
                api
                  .del(`/v1/domains/${siteId}/bans/${stepId}?ip=${encodeURIComponent(b.ip)}`)
                  .then(() => setList((l) => (l ?? []).filter((x) => x.ip !== b.ip)))
                  .catch(() => {})
                  .finally(() => setBusy(""));
              }}
            >
              Let off
            </button>
          </li>
        ))}
      </ul>
      {list.length > 20 && <p className="text-[12px] text-muted">and {list.length - 20} more</p>}
    </div>
  );
}

const moreForms: Record<string, true> = {
  rewrite: true,
  headers: true,
  body_rewrite: true,
  failover: true,
  balance: true,
  retry: true,
  limit: true,
  login: true,
  cache: true,
  maintenance: true,
  waitroom: true,
  firewall: true,
  geo: true,
  clean: true,
  ban: true,
  cors: true,
  body_limit: true,
  compress: true,
  allow: true,
  queue: true,
  forward_auth: true,
  client_cert: true,
  tap: true,
  alert: true,
  bot_check: true,
  images: true,
  query: true,
  signed: true,
  webhook: true,
};

const emptyAuth = (kind: ApiAuth["kind"], was?: ApiAuth): ApiAuth => ({
  kind,
  realm: was?.realm ?? "Restricted",
  users: was?.users ?? [],
  api_header: was?.api_header ?? "X-API-Key",
  api_keys: was?.api_keys ?? [],
  jwt: was?.jwt ?? { jwks_url: "", issuer: "", audience: "", header: "Authorization" },
  skip_paths: was?.skip_paths ?? [],
});

/** A new API key, made here and shown once: the edge keeps only its hash. */
function newKey(): string {
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  return "ayk_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * A login: people with passwords, API keys, or a JWT from your identity provider. Passwords and
 * keys are sent once and kept on the edge as hashes; the dashboard never sees them again.
 */
function LoginForm({ node, f, readOnly, onChange, next }: { node: ApiNode; f: string; readOnly: boolean; onChange: Patch; next: string }) {
  const a = node.auth;
  const kind = a?.kind ?? "basic";
  const [who, setWho] = useState("");
  const [pw, setPw] = useState("");
  const [label, setLabel] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const set = (patch: Partial<ApiAuth>, what: string) => onChange({ auth: { ...emptyAuth(kind, a), ...patch } }, what);
  return (
    <>
      <Choice
        label="Who gets in"
        value={kind}
        onChange={(v) => !readOnly && v !== kind && onChange({ auth: emptyAuth(v, a) }, `login by ${v === "basic" ? "password" : v === "api_key" ? "API key" : "JWT"}`)}
        options={[
          { value: "basic", label: "People", hint: "A name and a password" },
          { value: "api_key", label: "API keys", hint: "Apps send a key" },
          { value: "jwt", label: "JWT", hint: "From your sign-in provider" },
        ]}
      />

      {kind === "basic" && !a && (
        // One person, as login steps used to have.
        <>
          <Field id={`${f}-u`} label="Username" value={node.login_user ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ login_user: v.trim() }, `login user ${v.trim()}`)} />
          <Field
            id={`${f}-pw`}
            label={node.has_login || node.login_password ? "New password (empty: keep it)" : "Password"}
            type="password"
            value=""
            readOnly={readOnly}
            onCommit={(v) => v && onChange({ login_password: v }, "login password")}
          />
        </>
      )}

      {kind === "basic" && a && (
        <>
          <ul className="flex flex-col gap-1">
            {a.users.map((u) => (
              <li key={u.name} className="flex items-center gap-2 rounded-xl bg-surface px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{u.name}</span>
                <span className="text-[11.5px] text-muted">{u.password ? "new password, saved on Save" : "password set"}</span>
                {!readOnly && (
                  <button type="button" aria-label={`Remove ${u.name}`} className="grid size-7 place-items-center rounded-md text-muted hover:bg-err-soft hover:text-err" onClick={() => set({ users: a.users.filter((x) => x.name !== u.name) }, `login: removed ${u.name}`)}>
                    <X size={14} />
                  </button>
                )}
              </li>
            ))}
            {!a.users.length && <li className="text-[12.5px] text-warn">Nobody yet: add a person, or nobody gets in.</li>}
          </ul>
          {!readOnly && (
            <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
              <div className="field">
                <label htmlFor={`${f}-nu`}>Name</label>
                <input id={`${f}-nu`} className="input" value={who} onChange={(e) => setWho(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor={`${f}-np`}>Password</label>
                <input id={`${f}-np`} className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
              </div>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!who.trim() || pw.length < 8 || a.users.some((u) => u.name === who.trim())}
                title={pw && pw.length < 8 ? "At least 8 characters" : undefined}
                onClick={() => {
                  set({ users: [...a.users, { name: who.trim(), password: pw }] }, `login: added ${who.trim()}`);
                  setWho("");
                  setPw("");
                }}
              >
                Add
              </button>
            </div>
          )}
          <Field id={`${f}-realm`} label="Name on the sign-in prompt" value={a.realm ?? ""} readOnly={readOnly} onCommit={(v) => set({ realm: v.trim() || "Restricted" }, "login prompt name")} />
        </>
      )}

      {kind === "api_key" && a && (
        <>
          <Field id={`${f}-ah`} label="Header that carries the key" value={a.api_header ?? "X-API-Key"} readOnly={readOnly} onCommit={(v) => set({ api_header: v.trim() || "X-API-Key" }, `login key header ${v.trim()}`)} />
          <ul className="flex flex-col gap-1">
            {a.api_keys.map((k) => (
              <li key={k.id} className="flex items-center gap-2 rounded-xl bg-surface px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{k.label}</span>
                  <span className="block font-mono text-[11.5px] text-muted">{(k.prefix ?? k.key?.slice(0, 8) ?? "") + "…"}</span>
                </span>
                {!readOnly && (
                  <button type="button" aria-label={`Remove ${k.label}`} className="grid size-7 place-items-center rounded-md text-muted hover:bg-err-soft hover:text-err" onClick={() => set({ api_keys: a.api_keys.filter((x) => x.id !== k.id) }, `login: removed key ${k.label}`)}>
                    <X size={14} />
                  </button>
                )}
              </li>
            ))}
            {!a.api_keys.length && <li className="text-[12.5px] text-warn">No keys yet: make one, or nobody gets in.</li>}
          </ul>
          {shown && (
            <div className="rounded-xl border border-accent/30 bg-accent-soft px-3 py-2.5 text-[12.5px]">
              <p className="font-medium">Copy this key now. After Save, only its start is shown.</p>
              <p className="mt-1 font-mono break-all select-all">{shown}</p>
            </div>
          )}
          {!readOnly && (
            <div className="flex items-end gap-2">
              <div className="field flex-1">
                <label htmlFor={`${f}-kl`}>New key for</label>
                <input id={`${f}-kl`} className="input" placeholder="Mobile app" value={label} onChange={(e) => setLabel(e.target.value)} />
              </div>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  const key = newKey();
                  const name = label.trim() || "Unnamed key";
                  set({ api_keys: [...a.api_keys, { id: Math.random().toString(36).slice(2, 10), label: name, key, prefix: key.slice(0, 8) }] }, `login: new key ${name}`);
                  setShown(key);
                  setLabel("");
                }}
              >
                Make a key
              </button>
            </div>
          )}
        </>
      )}

      {kind === "jwt" && a && (
        <>
          <Field id={`${f}-jw`} label="JWKS URL (the provider's public keys)" value={a.jwt?.jwks_url ?? ""} readOnly={readOnly} onCommit={(v) => set({ jwt: { ...(a.jwt ?? emptyAuth("jwt").jwt!), jwks_url: v.trim() } }, "login JWKS URL")} />
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-ji`} label="Issuer (optional)" value={a.jwt?.issuer ?? ""} readOnly={readOnly} onCommit={(v) => set({ jwt: { ...(a.jwt ?? emptyAuth("jwt").jwt!), issuer: v.trim() } }, "login issuer")} />
            <Field id={`${f}-ja`} label="Audience (optional)" value={a.jwt?.audience ?? ""} readOnly={readOnly} onCommit={(v) => set({ jwt: { ...(a.jwt ?? emptyAuth("jwt").jwt!), audience: v.trim() } }, "login audience")} />
          </div>
          <Field id={`${f}-jh`} label="Header with the token" value={a.jwt?.header ?? "Authorization"} readOnly={readOnly} onCommit={(v) => set({ jwt: { ...(a.jwt ?? emptyAuth("jwt").jwt!), header: v.trim() || "Authorization" } }, "login token header")} />
        </>
      )}

      {a && (
        <LinesField id={`${f}-skip`} label="Paths anyone may open (end with * for a prefix)" rows={2} value={a.skip_paths} readOnly={readOnly} placeholder={"/health\n/public/*"} onCommit={(v) => set({ skip_paths: v }, "login: open paths")} />
      )}
      <LinesField id={`${f}-al`} label="Let these addresses in without a login" rows={2} value={node.allow_ips ?? []} readOnly={readOnly} placeholder={"10.0.0.0/8"} onCommit={(v) => onChange({ allow_ips: v }, "login: addresses let in")} />
      <p className="text-[12.5px] text-muted">Checked before {next}. Passwords and keys are kept on the edge as hashes only.</p>
    </>
  );
}

function StepForm({
  site,
  node,
  f,
  readOnly,
  onChange,
  outs,
  onPromote,
}: {
  /** the site it belongs to; missing for a loose step */
  site?: ApiDomain;
  node: ApiNode;
  f: string;
  readOnly: boolean;
  onChange: Patch;
  outs: { id: string; name: string }[];
  onPromote?: (edgeId: string) => void;
}) {
  const num = (s: string, fallback: number) => (Number.isFinite(Number(s)) && s.trim() !== "" ? Number(s) : fallback);
  const next = outs[0]?.name ?? "nothing yet";
  const note = (t: React.ReactNode) => <p className="text-[12.5px] text-muted">{t}</p>;
  switch (node.kind) {
    case "rewrite": {
      // Shown with the paths that really reach this step (from the path match in front of it).
      const reaching = site ? pathsReaching(site, node.id) : null;
      const miss = site ? rewriteMiss(site, node) : null;
      const strip = (node.strip_prefix ?? "").replace(/\/$/, "");
      const examples = (
        reaching
          ? reaching.flatMap((p) => (p.endsWith("*") ? [p.slice(0, -1) + "x"] : [p.replace(/\/$/, "") || "/", `${p.replace(/\/$/, "")}/page`]))
          : [strip || "/", `${strip}/users`]
      )
        .map((p) => p.replace(/\/+/g, "/") || "/")
        .filter((p, i, all) => all.indexOf(p) === i)
        .slice(0, 4);
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-sp`} label="Remove from the front" value={node.strip_prefix ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ strip_prefix: v.trim() || undefined }, `rewrite removes ${v.trim() || "nothing"}`)} />
            <Field id={`${f}-ap`} label="Put in front" value={node.add_prefix ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ add_prefix: v.trim() || undefined }, `rewrite adds ${v.trim() || "nothing"}`)} />
          </div>
          <div className="flex flex-col gap-1 rounded-xl bg-surface px-3 py-2.5 font-mono text-[12.5px]">
            {reaching && <span className="mb-1 font-sans text-[11.5px] text-muted">What reaches this step ({reaching.join(", ")}) becomes:</span>}
            {examples.map((p) => {
              const after = rewritePath(p, node.strip_prefix, node.add_prefix);
              return (
                <span key={p} className="flex items-center gap-2">
                  <span className="truncate">{p}</span>
                  <span className="text-muted">→</span>
                  <span className={cn("truncate font-medium", after === p && "text-muted")}>{after}</span>
                </span>
              );
            })}
          </div>
          {miss && (
            <div role="alert" className="flex gap-2.5 rounded-xl border border-warn/30 bg-warn-soft px-3 py-2.5 text-[12.5px] text-ink-2">
              <TriangleAlert size={15} className="mt-px shrink-0 text-warn" />
              <span>
                Only requests to <span className="font-mono">{miss.paths.join(", ")}</span> get here, so <span className="font-mono">{miss.strip}</span> is never removed. A request to{" "}
                <span className="font-mono">{miss.strip}/…</span> (like the assets a page loads) doesn&apos;t match and takes another route. To send those here too, add{" "}
                <span className="font-mono">{miss.strip}</span> to the path match in front of this step.
              </span>
            </div>
          )}
          {note(<>Then on to {next}. Visitors still see the address they asked for.</>)}
        </>
      );
    }
    case "headers":
      return (
        <>
          <p className="label">On the way in, to {next}</p>
          <PairsField id={`${f}-sq`} label="Set" value={node.set_request_headers ?? {}} readOnly={readOnly} placeholder="X-Tenant: acme" onCommit={(v) => onChange({ set_request_headers: v }, "headers: set on requests")} />
          <LinesField id={`${f}-rq`} label="Remove" rows={2} value={node.remove_request_headers ?? []} readOnly={readOnly} placeholder="X-Debug" onCommit={(v) => onChange({ remove_request_headers: v }, "headers: removed from requests")} />
          <p className="label mt-2">On the way out, to the visitor</p>
          <PairsField id={`${f}-ss`} label="Set" value={node.set_response_headers ?? {}} readOnly={readOnly} placeholder={"X-Frame-Options: DENY\nAccess-Control-Allow-Origin: *"} onCommit={(v) => onChange({ set_response_headers: v }, "headers: set on answers")} />
          <LinesField id={`${f}-rs`} label="Remove" rows={2} value={node.remove_response_headers ?? []} readOnly={readOnly} placeholder="Server" onCommit={(v) => onChange({ remove_response_headers: v }, "headers: removed from answers")} />
        </>
      );
    case "body_rewrite":
      return <BodyRulesEditor node={node} f={f} readOnly={readOnly} onChange={onChange} next={next} />;
    case "failover":
      return (
        <>
          <ol className="flex flex-col gap-1.5">
            {outs.map((o, i) => (
              <li key={o.id} className="flex items-center gap-3 rounded-xl bg-surface px-3 py-2">
                <span className={cn("num grid size-6 shrink-0 place-items-center rounded-full text-[11.5px] font-semibold", i === 0 ? "bg-ink text-white" : "bg-bg text-ink-2")}>{i + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{o.name}</span>
                  <span className="block text-[11.5px] text-muted">{i === 0 ? "main" : `backup ${i}`}</span>
                </span>
                {i > 0 && !readOnly && onPromote && (
                  <button type="button" className="btn btn--quiet btn--sm" onClick={() => onPromote(o.id)}>
                    Make main
                  </button>
                )}
              </li>
            ))}
          </ol>
          {note(
            outs.length < 2
              ? "Drag a second cable from this step to a backup service."
              : "Every request goes to the main one. When it is down or answers 502, 503 or 504, the next one answers instead, and the visitor never sees the failure.",
          )}
        </>
      );
    case "balance":
      return (
        <>
          <Choice
            label="How to pick"
            value={node.balance ?? "round_robin"}
            onChange={(v) => !readOnly && onChange({ balance: v }, `balance ${v.replace("_", " ")}`)}
            options={[
              { value: "round_robin", label: "In turn", hint: "One each, in order" },
              { value: "least_conn", label: "Least busy", hint: "Fewest open requests" },
              { value: "sticky", label: "Sticky", hint: "Same visitor, same service" },
              { value: "random", label: "Random", hint: "Any of them" },
            ]}
          />
          {note(
            outs.length < 2
              ? "Drag more cables from this step to the services that share the load."
              : `Shared between ${outs.map((o) => o.name).join(", ")}. A service that is down is skipped; a failed request gets one more try on another.`,
          )}
          {node.balance === "sticky" && note("Sticky goes by the visitor’s address as the edge works it out. A header or a cookie a visitor sends does not change which service they get.")}
        </>
      );
    case "retry":
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-n`} label="Tries again" type="number" unit="times" value={node.retries ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ retries: Math.max(0, Math.min(5, num(v, 2))) }, `retry ${v} times`)} />
            <Field id={`${f}-t`} label="Time limit per try" type="number" unit="ms" value={node.timeout_ms ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ timeout_ms: Math.max(0, num(v, 0)) }, `retry time limit ${v} ms`)} />
          </div>
          {note(<>After a 502, 503, 504 or the time limit, {next} is asked again. Only GET, HEAD, OPTIONS, PUT and DELETE: a POST could be done twice.</>)}
        </>
      );
    case "limit": {
      const key = node.limit_key ?? "ip";
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-r`} label="Requests a second" type="number" value={node.limit_rps ?? 1} readOnly={readOnly} onCommit={(v) => onChange({ limit_rps: Math.max(1, num(v, 5)) }, `limit ${v}/s`)} />
            <Field id={`${f}-b`} label="Burst" type="number" value={node.limit_burst ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ limit_burst: Math.max(0, num(v, 0)) }, `limit burst ${v}`)} />
          </div>
          <Choice
            label="Counted per"
            value={key}
            onChange={(v) => !readOnly && onChange({ limit_key: v === "ip" ? undefined : v, limit_header: v === "api_key" ? (node.limit_header ?? "X-API-Key") : v === "header" ? node.limit_header : undefined }, `limit counted per ${v.replace("_", " ")}`)}
            options={[
              { value: "ip", label: "Address", hint: "Each visitor address" },
              { value: "api_key", label: "API key", hint: "Each key sent" },
              { value: "header", label: "Header", hint: "Each value of a header" },
            ]}
          />
          {key !== "ip" && (
            <Field id={`${f}-kh`} label="Header" value={node.limit_header ?? (key === "api_key" ? "X-API-Key" : "")} readOnly={readOnly} onCommit={(v) => onChange({ limit_header: v.trim() || undefined }, `limit counted by ${v.trim()}`)} />
          )}
          <Choice
            label="Over the limit, answer"
            value={node.limit_status ?? 429}
            onChange={(v) => !readOnly && onChange({ limit_status: v === 429 ? undefined : v }, `limit answers ${v}`)}
            options={[
              { value: 429, label: "429", hint: "Too many requests" },
              { value: 503, label: "503", hint: "Busy, try later" },
            ]}
          />
          <LinesField id={`${f}-al`} label="Never limit these addresses" rows={2} value={node.allow_ips ?? []} readOnly={readOnly} placeholder={"10.0.0.0/8"} onCommit={(v) => onChange({ allow_ips: v }, "limit: addresses it never counts")} />
          {note(<>Beyond it, requests get {node.limit_status ?? 429} and try again a second later. Without the header, a visitor counts by address.</>)}
        </>
      );
    }
    case "login":
      return <LoginForm node={node} f={f} readOnly={readOnly} onChange={onChange} next={next} />;
    case "firewall": {
      const w = node.waf ?? { mode: "prevention", ruleset: "owasp-crs-v4", paranoia: 1, anomaly_threshold: 5, exclusions: [] };
      const set = (patch: Partial<typeof w>, what: string) => onChange({ waf: { ...w, ...patch } }, what);
      return (
        <>
          <Choice
            label="When a request looks like an attack"
            value={w.mode}
            onChange={(v) => !readOnly && set({ mode: v }, v === "prevention" ? "firewall blocks" : "firewall watches")}
            options={[
              { value: "prevention", label: "Block it", hint: "403, never reaches the service" },
              { value: "detection", label: "Watch", hint: "Let it through, write it down" },
            ]}
          />
          <Choice
            label="How strict"
            value={w.paranoia}
            onChange={(v) => !readOnly && set({ paranoia: v }, `firewall strictness ${v}`)}
            options={[
              { value: 1, label: "1", hint: "Few false alarms" },
              { value: 2, label: "2", hint: "More checks" },
              { value: 3, label: "3", hint: "Strict" },
              { value: 4, label: "4", hint: "Strictest" },
            ]}
          />
          <Field id={`${f}-th`} label="Score that counts as an attack" type="number" value={w.anomaly_threshold} readOnly={readOnly} onCommit={(v) => set({ anomaly_threshold: Math.max(1, Math.min(100, num(v, 5))) }, `firewall threshold ${v}`)} />
          <LinesField
            id={`${f}-ex`}
            label="Rules not to apply below a path (rule: /path)"
            rows={2}
            value={w.exclusions.map((x) => `${x.rule_id}: ${x.path}`)}
            readOnly={readOnly}
            placeholder={"942100: /api/search"}
            onCommit={(v) =>
              set(
                {
                  exclusions: v
                    .map((l) => l.split(":").map((s) => s.trim()))
                    .filter(([id, p]) => id && p)
                    .map(([rule_id, path]) => ({ rule_id, path })),
                },
                "firewall exceptions",
              )
            }
          />
          <LinesField id={`${f}-al`} label="Never check these addresses" rows={2} value={node.allow_ips ?? []} readOnly={readOnly} placeholder={"10.0.0.0/8"} onCommit={(v) => onChange({ allow_ips: v }, "firewall: addresses it never checks")} />
          {note(<>OWASP Core Rule Set: SQL injection, XSS, remote code, path tricks. What it stops or sees is on the site&apos;s Security tab, with a way to allow one rule on one path.</>)}
        </>
      );
    }
    case "geo": {
      const g = node.geo ?? { mode: "block", block_countries: [], block_asn: [], allow_ips: [] };
      const set = (patch: Partial<typeof g>, what: string) => onChange({ geo: { ...g, ...patch } }, what);
      return (
        <>
          <Choice
            label="Countries listed"
            value={g.mode}
            onChange={(v) => !readOnly && set({ mode: v }, v === "allow" ? "only listed countries come in" : "listed countries stay out")}
            options={[
              { value: "block", label: "Stay out", hint: "Everyone else comes in" },
              { value: "allow", label: "Only these", hint: "Everyone else stays out" },
            ]}
          />
          <LinesField id={`${f}-cc`} label="Countries (two-letter codes)" rows={2} value={g.block_countries} readOnly={readOnly} placeholder={"RU\nKP"} onCommit={(v) => set({ block_countries: v.map((x) => x.toUpperCase()) }, "countries")} />
          <LinesField id={`${f}-asn`} label="Networks that stay out (AS numbers)" rows={2} value={g.block_asn} readOnly={readOnly} placeholder={"AS13335"} onCommit={(v) => set({ block_asn: v.map((x) => x.toUpperCase()) }, "networks")} />
          <LinesField id={`${f}-ok`} label="Always let these addresses in" rows={2} value={g.allow_ips} readOnly={readOnly} placeholder={"203.0.113.7"} onCommit={(v) => set({ allow_ips: v }, "countries: always let in")} />
          {note("Visitors kept out get 403. The country comes from Cloudflare, or from the GeoIP file when the edge has one; a visitor whose country is unknown is never kept out by it.")}
        </>
      );
    }
    case "clean": {
      const m = node.masking ?? { mask_pii: false, mask_cards: false, mask_tokens: false };
      const set = (patch: Partial<typeof m>, what: string) => onChange({ masking: { ...m, ...patch } }, what);
      const rules = site?.response_sanitizer.length ?? 0;
      return (
        <>
          <p className="text-[13px]">
            {rules ? (
              <>
                The site&apos;s <span className="font-medium">{rules} cleaning {rules === 1 ? "rule" : "rules"}</span> run on what comes back from {next}.
              </>
            ) : (
              <>The site has no cleaning rules yet: answers pass as they are.</>
            )}{" "}
            {site && (
              <Link href={`/sites/${site.id}/sanitizer`} className="link">
                Edit the rules
              </Link>
            )}
          </p>
          <ToggleRow label="Mask personal data" hint="Emails, phone numbers" checked={m.mask_pii} onChange={(v) => !readOnly && set({ mask_pii: v }, `mask personal data ${v ? "on" : "off"}`)} />
          <ToggleRow label="Mask card numbers" hint="Leaves the last four" checked={m.mask_cards} onChange={(v) => !readOnly && set({ mask_cards: v }, `mask card numbers ${v ? "on" : "off"}`)} />
          <ToggleRow label="Mask tokens" hint="Keys, bearer tokens, passwords" checked={m.mask_tokens} onChange={(v) => !readOnly && set({ mask_tokens: v }, `mask tokens ${v ? "on" : "off"}`)} />
          {note("Masking applies to the answers a rule cleans. Put this step first in front of the routes to clean every answer, the edge's own errors too.")}
        </>
      );
    }
    case "cache":
      return (
        <>
          <Field id={`${f}-ttl`} label="Keep answers for" type="number" unit="seconds" value={node.cache_ttl_s ?? 60} readOnly={readOnly} onCommit={(v) => onChange({ cache_ttl_s: Math.max(1, num(v, 60)) }, `cache ${v} s`)} />
          <div className="-mt-3 flex flex-wrap gap-1.5">
            {[
              [60, "1 min"],
              [300, "5 min"],
              [3600, "1 hour"],
              [86400, "1 day"],
            ].map(([s, w]) => (
              <button key={s} type="button" disabled={readOnly} onClick={() => onChange({ cache_ttl_s: s as number }, `cache ${w}`)} className={cn("h-7 rounded-full px-2.5 text-[12px] font-medium", node.cache_ttl_s === s ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2")}>
                {w}
              </button>
            ))}
          </div>
          <LinesField id={`${f}-cp`} label="Only these paths (empty: every GET)" rows={2} value={node.cache_paths ?? []} readOnly={readOnly} placeholder={"/static\n/api/products"} onCommit={(v) => onChange({ cache_paths: v.length ? v : undefined }, "cache paths")} />
          <Field id={`${f}-mx`} label="Largest answer kept" type="number" unit="KB" value={node.cache_max_kb || 512} readOnly={readOnly} onCommit={(v) => onChange({ cache_max_kb: Math.max(1, Math.min(10240, num(v, 512))) }, `cache up to ${v} KB`)} />
          <ToggleRow
            label="Share one call between identical requests"
            hint="A burst of the same GET waits for the first answer"
            checked={!!node.cache_coalesce}
            onChange={(v) => !readOnly && onChange({ cache_coalesce: v || undefined }, `cache shares calls ${v ? "on" : "off"}`)}
          />
          <ToggleRow
            label="Show the last answer when the service fails"
            hint="For up to a day after it ran out"
            checked={!!node.cache_stale_s}
            onChange={(v) => !readOnly && onChange({ cache_stale_s: v ? 86400 : undefined }, `cache covers failures ${v ? "on" : "off"}`)}
          />
          {note(<>GET answers from {next} are kept and given again without asking. Never for visitors with a cookie or a login, never answers that set a cookie.</>)}
        </>
      );
    case "maintenance":
      return (
        <>
          <BodyField id={`${f}-msg`} label="Message" rows={3} value={node.mock_body ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ mock_body: v }, "maintenance message")} />
          <LinesField
            id={`${f}-allow`}
            label="Still let these addresses in"
            value={node.allow_ips ?? []}
            readOnly={readOnly}
            placeholder={"203.0.113.7\n10.0.0.0/8"}
            onCommit={(v) => onChange({ allow_ips: v }, "maintenance: who still gets in")}
          />
          {note(outs.length ? <>Everyone else gets a 503 page that says it will be back soon. Listed addresses go on to {next}.</> : "Everyone gets a 503 page that says it will be back soon.")}
        </>
      );
    case "ban": {
      const to = (b: string) => {
        const e = site?.routes.edges.find((x) => x.from === node.id && (b ? x.branch === b : !x.branch));
        return e ? outs.find((o) => o.id === e.id)?.name : undefined;
      };
      const caught = site ? site.routes.edges.some((x) => x.from === node.id && x.branch === "caught") : false;
      return (
        <>
          <LinesField
            id={`${f}-bp`}
            label="Decoy paths (empty: the usual ones)"
            rows={3}
            value={node.ban_paths ?? []}
            readOnly={readOnly}
            placeholder={"/.env*\n/.git/*\n/wp-admin*\n/phpmyadmin*"}
            onCommit={(v) => onChange({ ban_paths: v.length ? v : undefined }, "ban: decoy paths")}
          />
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-bm`} label="Kept off for" type="number" unit="min" value={node.ban_minutes || 30} readOnly={readOnly} onCommit={(v) => onChange({ ban_minutes: Math.max(1, Math.min(10080, num(v, 30))) }, `ban for ${v} min`)} />
            <Field id={`${f}-bt`} label="Decoy waits" type="number" unit="s" value={node.ban_tarpit_sec ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ ban_tarpit_sec: Math.max(0, Math.min(10, num(v, 0))) }, `ban: decoy waits ${v} s`)} />
          </div>
          <Field
            id={`${f}-bs`}
            label="Also ban after refused answers in a minute (0: never)"
            type="number"
            value={node.ban_strikes ?? 0}
            readOnly={readOnly}
            onCommit={(v) => onChange({ ban_strikes: Math.max(0, Math.min(1000, num(v, 0))) || undefined }, `ban after ${v} refused answers`)}
          />
          <LinesField id={`${f}-ba`} label="Never ban these addresses" rows={2} value={node.allow_ips ?? []} readOnly={readOnly} placeholder={"203.0.113.7\n10.0.0.0/8"} onCommit={(v) => onChange({ allow_ips: v }, "ban: addresses it never bans")} />
          <ToggleRow
            label="Banned visitors get a refusal"
            hint="Only the first request goes down the caught cable; the rest get 403"
            checked={!!node.ban_refuse}
            onChange={(v) => !readOnly && onChange({ ban_refuse: v || undefined }, `ban refuses repeat visits ${v ? "on" : "off"}`)}
          />
          {site && (
            <BranchRows
              rows={[
                { word: "Everyone else, on to", name: to(""), hint: "drag from the step’s ON dot to where requests go next" },
                { word: "Caught, to", name: to("caught"), hint: "drag from the step’s CAUGHT dot to a service, a fixed response or anything else", dashed: true },
              ]}
            />
          )}
          {note(
            caught
              ? "A caught request goes down the caught cable with the headers X-Ayana-Caught (honeypot or banned) and X-Ayana-Ban-Step. If that service is down, the visitor gets a 404."
              : "With no caught cable, a decoy gets a 404 and a banned visitor a 403. Draw one to send them to a service of your own instead.",
          )}
          {site && site.id !== "loose" && <BansList siteId={site.id} stepId={node.id} />}
        </>
      );
    }
    case "cors":
      return (
        <>
          <LinesField id={`${f}-co`} label="Origins that may call" rows={3} value={node.cors_origins ?? []} readOnly={readOnly} placeholder={"https://app.example.com\nhttps://*.example.com"} onCommit={(v) => onChange({ cors_origins: v }, "cors: origins")} />
          <LinesField id={`${f}-cm`} label="Methods (empty: the usual ones)" rows={2} value={node.cors_methods ?? []} readOnly={readOnly} placeholder={"GET\nPOST"} onCommit={(v) => onChange({ cors_methods: v.length ? v.map((x) => x.toUpperCase()) : undefined }, "cors: methods")} />
          <LinesField id={`${f}-ch`} label="Headers (empty: what the browser asks for)" rows={2} value={node.cors_headers ?? []} readOnly={readOnly} placeholder={"Content-Type\nAuthorization"} onCommit={(v) => onChange({ cors_headers: v.length ? v : undefined }, "cors: headers")} />
          <ToggleRow label="Allow cookies and logins" hint="Needs every origin named, never *" checked={!!node.cors_credentials} onChange={(v) => !readOnly && onChange({ cors_credentials: v || undefined }, `cors cookies ${v ? "on" : "off"}`)} />
          <Field id={`${f}-cx`} label="Browsers remember the answer for" type="number" unit="s" value={node.cors_max_age_s || 600} readOnly={readOnly} onCommit={(v) => onChange({ cors_max_age_s: Math.max(0, Math.min(86400, num(v, 600))) }, `cors remembered ${v} s`)} />
          {note(<>The browser’s question before a call is answered here and never reaches {next}. Origins not listed get no CORS headers, so the browser blocks them.</>)}
        </>
      );
    case "body_limit":
      return (
        <>
          <Field id={`${f}-kb`} label="Biggest request body" type="number" unit="KB" value={node.max_body_kb ?? 1024} readOnly={readOnly} onCommit={(v) => onChange({ max_body_kb: Math.max(1, num(v, 1024)) }, `body limit ${v} KB`)} />
          <div className="-mt-3 flex flex-wrap gap-1.5">
            {[
              [128, "128 KB"],
              [1024, "1 MB"],
              [10240, "10 MB"],
              [102400, "100 MB"],
            ].map(([kb, w]) => (
              <button key={kb} type="button" disabled={readOnly} onClick={() => onChange({ max_body_kb: kb as number }, `body limit ${w}`)} className={cn("h-7 rounded-full px-2.5 text-[12px] font-medium", node.max_body_kb === kb ? "bg-ink text-white" : "bg-surface text-ink-2 hover:bg-surface-2")}>
                {w}
              </button>
            ))}
          </div>
          {note(<>A request with a bigger body gets a 413 and never reaches {next}. Uploads sent in pieces are cut off at the limit.</>)}
        </>
      );
    case "tap":
      return <TapForm siteId={site?.id} node={node} />;
    case "alert":
      return <AlertForm siteId={site?.id} node={node} f={f} readOnly={readOnly} onChange={onChange} />;
    case "bot_check":
      return (
        <>
          <ToggleRow label="Check every visitor" hint="Off: only those that look like scripts" checked={!!node.challenge_all} onChange={(v) => !readOnly && onChange({ challenge_all: v }, `check every visitor ${v ? "on" : "off"}`)} />
          <ToggleRow label="Let search engines by" hint="Known by name only, which a bot can fake" checked={!!node.allow_crawlers} onChange={(v) => !readOnly && onChange({ allow_crawlers: v }, `search engines ${v ? "by" : "checked"}`)} />
          {note(<>The check is a moment of work in the browser, then a pass for 12 hours. Programs without a browser can’t reach {next}: leave APIs and webhooks out of it.</>)}
        </>
      );
    case "images":
      return (
        <>
          <ToggleRow label="Send WebP" hint="To browsers that read it" checked={!!node.webp} onChange={(v) => !readOnly && onChange({ webp: v }, `WebP ${v ? "on" : "off"}`)} />
          <Field id={`${f}-iw`} label="At most this wide (0: as it is)" type="number" unit="px" value={node.max_width ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ max_width: Math.max(0, Math.min(8000, num(v, 1920))) }, `images at most ${v} px`)} />
          <Field id={`${f}-iq`} label="Quality" type="number" value={node.quality || 80} readOnly={readOnly} onCommit={(v) => onChange({ quality: Math.max(1, Math.min(100, num(v, 80))) }, `image quality ${v}`)} />
          {note(<>JPEG and PNG from {next}. Add ?w=640 to an address for a narrower one. Each size is made once.</>)}
        </>
      );
    case "forward_auth":
      return (
        <>
          <Field id={`${f}-au`} label="Ask this address" value={node.address ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ address: v.trim() }, `sign-in server ${v.trim()}`)} />
          <LinesField id={`${f}-ah`} label="Pass on from its answer (one a line)" value={node.copy_headers ?? []} readOnly={readOnly} placeholder={"Remote-User\nRemote-Email"} onCommit={(v) => onChange({ copy_headers: v }, "sign-in headers")} />
          {note(<>It gets the visitor’s cookies. A 2xx lets the request on to {next}; anything else, such as its sign-in page, goes back to the visitor.</>)}
        </>
      );
    case "client_cert":
      return (
        <>
          <LinesField id={`${f}-ca`} label="Certificate of your CA (PEM)" rows={6} value={node.ca_pem?.trim().split("\n") ?? []} readOnly={readOnly} placeholder={"-----BEGIN CERTIFICATE-----\n…"} onCommit={(v) => onChange({ ca_pem: v.join("\n") }, "client certificate CA")} />
          {note(<>Needs HTTPS on this site, served by Ayana (not behind a tunnel or another proxy). {next} gets the caller’s name in X-Ayana-Client-Cert.</>)}
        </>
      );
    case "signed":
      return <SignedForm siteId={site?.id} node={node} f={f} readOnly={readOnly} onChange={onChange} />;
    case "webhook":
      return <WebhookForm node={node} f={f} readOnly={readOnly} onChange={onChange} />;
    case "queue":
      return (
        <>
          <Field id={`${f}-qm`} label="At most, at once" type="number" unit="requests" value={node.max_active ?? 50} readOnly={readOnly} onCommit={(v) => onChange({ max_active: Math.max(1, num(v, 50)) }, `queue ${v}`)} />
          <Field id={`${f}-qw`} label="The next one waits at most" type="number" unit="ms" value={node.timeout_ms ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ timeout_ms: Math.max(0, Math.min(60000, num(v, 2000))) }, `queue waits ${v} ms`)} />
          {note(<>{next} never has more than that many requests at once. Whoever waits too long gets a 503.</>)}
        </>
      );
    case "allow":
      return (
        <>
          <LinesField id={`${f}-only`} label="Addresses that may pass (one a line)" rows={4} value={node.allow_ips ?? []} readOnly={readOnly} placeholder={"203.0.113.7\n10.0.0.0/8"} onCommit={(v) => onChange({ allow_ips: v }, "address list")} />
          {note(<>Everyone else gets a 403 and never reaches {next}.</>)}
        </>
      );
    case "query":
      return (
        <>
          <LinesField id={`${f}-qr`} label="Remove (end with * for a prefix)" rows={3} value={node.remove_query ?? []} readOnly={readOnly} placeholder={"utm_*\nfbclid"} onCommit={(v) => onChange({ remove_query: v }, "query: removed")} />
          <PairsField id={`${f}-qs`} label="Set" value={node.set_query ?? {}} readOnly={readOnly} placeholder="version: 2" onCommit={(v) => onChange({ set_query: v }, "query: set")} />
          {note(<>Then on to {next}. Visitors still see the address they asked for.</>)}
        </>
      );
    case "compress":
      return note(<>Text, JSON, scripts and SVG coming back from {next} are sent gzipped to browsers that ask for it. Small answers, images, streams and answers the service already compressed pass as they are. Put it before a cache, not after.</>);
    case "waitroom":
      return (
        <>
          <Field id={`${f}-max`} label="At most, at once" type="number" unit="requests" value={node.max_active ?? 100} readOnly={readOnly} onCommit={(v) => onChange({ max_active: Math.max(1, num(v, 100)) }, `waiting room ${v}`)} />
          {note(<>Requests beyond that wait on a short page that tries again by itself every 10 seconds, so {next} is never swamped.</>)}
        </>
      );
  }
  return null;
}

const TYPES_DEFAULT = "text/html, text/css, text/plain, text/javascript, application/javascript, application/json, application/xml, text/xml, image/svg+xml";

/**
 * The rules of a body rewrite: each a find and a replace, plain text or regex, any case or not,
 * run in order. Below them, a sample to try them on, rewritten as you type.
 */
function BodyRulesEditor({ node, f, readOnly, onChange, next }: { node: ApiNode; f: string; readOnly: boolean; onChange: Patch; next: string }) {
  const [rules, setRules] = useState<BodyRule[]>(node.body_rules ?? []);
  // Saved rules changed elsewhere (undo, discard): show those. Not a remount, so typing keeps focus.
  const saved = JSON.stringify(node.body_rules ?? []);
  const [seen, setSeen] = useState(saved);
  if (saved !== seen) {
    setSeen(saved);
    setRules(node.body_rules ?? []);
  }
  const [sample, setSample] = useState(`<link href="/assets/app.css">\n<script src="/assets/app.js"></script>\n<a href="http://internal:8080/x">x</a>`);
  const commit = (rs: BodyRule[], what: string) => {
    setRules(rs);
    onChange({ body_rules: rs.filter((r) => r.find) }, what);
  };
  const edit = (i: number, patch: Partial<BodyRule>) => setRules((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const changed = JSON.stringify(rules.filter((r) => r.find)) !== JSON.stringify(node.body_rules ?? []);
  const { out, count, errors } = previewBodyRules(sample, rules);
  const toggle = (on: boolean) => cn("h-7 rounded-md px-2 font-mono text-[12px] font-semibold transition-colors", on ? "bg-ink text-white" : "bg-bg text-muted hover:text-ink");
  return (
    <>
      <div className="flex flex-col gap-2">
        {rules.map((r, i) => (
          <div key={i} className="flex flex-col gap-1.5 rounded-xl bg-surface p-2.5">
            <div className="flex items-center gap-1.5">
              <span className="num w-5 shrink-0 text-center text-[11.5px] text-muted">{i + 1}</span>
              <input
                aria-label={`Rule ${i + 1}: find`}
                className="input h-8 min-w-0 flex-1 px-2 font-mono text-[12.5px]"
                placeholder={r.regex ? "https?://internal(:\\d+)?" : '"/assets/'}
                value={r.find}
                readOnly={readOnly}
                spellCheck={false}
                onChange={(e) => edit(i, { find: e.target.value })}
                onBlur={() => changed && commit(rules, `body rewrite: rule ${i + 1}`)}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-5 shrink-0 text-center text-[12px] text-muted">→</span>
              <input
                aria-label={`Rule ${i + 1}: replace with`}
                className="input h-8 min-w-0 flex-1 px-2 font-mono text-[12.5px]"
                placeholder={r.regex ? "https://example.com$1" : '"/home/assets/'}
                value={r.replace}
                readOnly={readOnly}
                spellCheck={false}
                onChange={(e) => edit(i, { replace: e.target.value })}
                onBlur={() => changed && commit(rules, `body rewrite: rule ${i + 1}`)}
              />
            </div>
            <div className="flex items-center gap-1 pl-6">
              <button type="button" disabled={readOnly} aria-pressed={!!r.regex} title="Regex (RE2): groups as $1 or ${name}" className={toggle(!!r.regex)} onClick={() => commit(rules.map((x, k) => (k === i ? { ...x, regex: !x.regex } : x)), `body rewrite: rule ${i + 1} ${r.regex ? "plain text" : "regex"}`)}>
                .*
              </button>
              <button type="button" disabled={readOnly} aria-pressed={!!r.ignore_case} title="Any case" className={toggle(!!r.ignore_case)} onClick={() => commit(rules.map((x, k) => (k === i ? { ...x, ignore_case: !x.ignore_case } : x)), `body rewrite: rule ${i + 1} case`)}>
                Aa
              </button>
              {errors[i] && <span className="min-w-0 flex-1 truncate pl-1 text-[11.5px] text-err" title={errors[i] ?? ""}>{errors[i]}</span>}
              {!readOnly && (
                <button type="button" aria-label={`Remove rule ${i + 1}`} className="ml-auto grid size-7 place-items-center rounded-md text-faint hover:bg-err-soft hover:text-err" onClick={() => commit(rules.filter((_, k) => k !== i), "body rewrite: removed a rule")}>
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        ))}
        {!readOnly && (
          <button type="button" className="btn btn--secondary btn--sm self-start" onClick={() => setRules((rs) => [...rs, { find: "", replace: "" }])}>
            <Plus size={14} /> Add a rule
          </button>
        )}
      </div>

      <div className="field">
        <label htmlFor={`${f}-sample`}>Try it on</label>
        <textarea id={`${f}-sample`} rows={3} className="input h-auto resize-y py-2 font-mono text-[12px]" value={sample} spellCheck={false} onChange={(e) => setSample(e.target.value)} />
        <div className="mt-1.5 rounded-xl bg-surface px-3 py-2">
          <p className="mb-1 text-[11.5px] text-muted">
            {count} {count === 1 ? "replacement" : "replacements"}
          </p>
          <pre className="font-mono text-[12px] break-all whitespace-pre-wrap">{out || " "}</pre>
        </div>
      </div>

      <details className="text-[13px]">
        <summary className="cursor-pointer text-muted">Which answers, redirects and cookies</summary>
        <div className="mt-3 flex flex-col gap-4">
          <LinesField id={`${f}-types`} label="Rewrite these types (empty: the usual text types)" rows={2} value={node.body_types ?? []} readOnly={readOnly} placeholder={TYPES_DEFAULT} onCommit={(v) => onChange({ body_types: v }, "body rewrite: types")} />
          <Field id={`${f}-max`} label="Largest answer to rewrite (0: 2048)" type="number" unit="KB" value={node.body_max_kb ?? 0} readOnly={readOnly} onCommit={(v) => onChange({ body_max_kb: Math.max(0, Number(v) || 0) }, `body rewrite: up to ${v} KB`)} />
          <div className="grid grid-cols-2 gap-3">
            <Field id={`${f}-lf`} label="Redirects starting with" value={node.location_from ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ location_from: v.trim() || undefined }, "body rewrite: redirects")} />
            <Field id={`${f}-lt`} label="Start with instead" value={node.location_to ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ location_to: v.trim() || undefined }, "body rewrite: redirects")} />
          </div>
          <p className="-mt-2 text-[12.5px] text-muted">Also moves a cookie&apos;s Path, so a login cookie set for /app works under /home/app.</p>
        </div>
      </details>

      <p className="text-[12.5px] text-muted">
        Answers from {next} are held until whole, rewritten, then sent. Images, streams, answers over the size limit and brotli-packed ones pass unchanged; the edge asks {next} for an answer it can read.
      </p>
    </>
  );
}

/** A local tunnel: what reaches it goes to the app connected with `ayana link`. */
function TunnelForm({ site, node, readOnly, onChange, f }: { site: ApiDomain; node: ApiNode; readOnly: boolean; onChange: (patch: Partial<ApiNode>, what: string) => void; f: string }) {
  const match = site.routes.edges.map((e) => (e.to === node.id ? site.routes.nodes.find((n) => n.id === e.from) : undefined)).find((n) => n?.kind === "match");
  const cmd = `ayana link -edge EDGE_ADDRESS -token YOUR_TOKEN -tunnel ${node.tunnel_id || "tun_dev"} -port 3000`;
  return (
    <>
      <Field id={`${f}-t`} label="Tunnel" value={node.tunnel_id ?? ""} readOnly={readOnly} onCommit={(v) => onChange({ tunnel_id: v.trim() }, `local tunnel ${v.trim()}`)} />
      <div>
        <p className="field-label mb-2">Run this where your app runs</p>
        <pre className="code text-[12px] whitespace-pre-wrap break-all">{cmd}</pre>
      </div>
      <p className="text-[12.5px] text-muted">
        {match ? `Only requests with ${match.header}: ${match.value} go through the tunnel; everyone else keeps the everyday route.` : `${siteName(site.host)} sends its traffic through this tunnel.`} Until the tunnel connects, those
        requests get 502 tunnel_not_connected.
      </p>
    </>
  );
}

function BodyField({ id, value, onCommit, readOnly, label = "Body", rows = 6 }: { id: string; value: string; onCommit: (v: string) => void; readOnly?: boolean; label?: string; rows?: number }) {
  const [v, setV] = useState(value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} rows={rows} readOnly={readOnly} className="input h-auto resize-y py-2 font-mono text-[12.5px]" value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onCommit(v)} />
    </div>
  );
}

/* ---------------- one cable inside a site ---------------- */

function Figure({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-xl bg-surface px-3 py-2.5">
      <p className={cn("figure text-[18px]", tone)}>{value}</p>
      <p className="text-[12px] text-muted">{label}</p>
    </div>
  );
}

export function CablePanel({
  site,
  edge,
  services,
  readOnly,
  stats,
  onWeight,
  onNodeChange,
  onRemove,
  onBack,
}: {
  site: ApiDomain;
  edge: ApiEdge;
  services: ApiService[];
  readOnly: boolean;
  /** live numbers for this cable, when the edge reports them */
  stats?: { rps: number; p95_ms: number; error_pct: number };
  onWeight: (w: number) => void;
  /** change the step at the far end (a service's breaker and draining are per site) */
  onNodeChange: (nodeId: string, patch: Partial<ApiNode>, what: string) => void;
  onRemove: () => void;
  onBack: () => void;
}) {
  const from = site.routes.nodes.find((n) => n.id === edge.from);
  const to = site.routes.nodes.find((n) => n.id === edge.to);
  const svc = to?.service_id ? services.find((s) => s.id === to.service_id) : undefined;
  const breaker = to?.circuit_breaker;
  const name = to ? nodeName(site, to.id, services) : "";
  return (
    <div className="flex flex-col gap-6">
      <div>
        <button type="button" onClick={onBack} className="link text-[12.5px] text-muted">
          ← {siteName(site.host)}
        </button>
        <p className="label mt-3">Cable</p>
        <h2 className="display mt-1 text-[20px] leading-snug break-all">
          {nodeName(site, edge.from, services)}
          <span className="text-faint"> → </span>
          {nodeName(site, edge.to, services)}
        </h2>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Figure label="req/s" value={stats ? stats.rps.toFixed(stats.rps < 10 ? 1 : 0) : "—"} />
        <Figure label="p95" value={stats ? `${Math.round(stats.p95_ms)} ms` : "—"} />
        <Figure label="errors" value={stats ? `${stats.error_pct.toFixed(1)}%` : "—"} tone={stats && stats.error_pct >= 5 ? "text-err" : undefined} />
      </div>
      {from?.kind === "splitter" && <Slider id={`cable-${edge.id}`} label="Share of the split" value={edge.weight ?? 0} readOnly={readOnly} onCommit={onWeight} />}
      {to?.kind === "upstream" && (
        <div className="flex flex-col gap-4 border-t border-line pt-5">
          <p className="text-[14px] font-medium">
            {name} on {siteName(site.host)}
            {svc?.breaker_open && <span className="ml-2 text-[12.5px] font-normal text-warn">cut off right now</span>}
          </p>
          <ToggleRow
            label="Circuit breaker"
            hint="Stop sending traffic when errors pile up, then let a few requests test it again."
            checked={!!breaker}
            onChange={(v) => !readOnly && onNodeChange(to.id, { circuit_breaker: v ? { error_threshold_pct: 50, cooldown_sec: 15 } : undefined }, `${name} breaker ${v ? "on" : "off"}`)}
          />
          {breaker && (
            <div className="grid grid-cols-2 gap-3">
              <Field
                id={`cb-t-${to.id}`}
                label="Cut off at"
                type="number"
                unit="% errors"
                value={breaker.error_threshold_pct}
                readOnly={readOnly}
                onCommit={(v) => onNodeChange(to.id, { circuit_breaker: { ...breaker, error_threshold_pct: Math.max(1, Math.min(100, Number(v) || 50)) } }, `${name} breaker at ${v}%`)}
              />
              <Field
                id={`cb-c-${to.id}`}
                label="Test again after"
                type="number"
                unit="s"
                value={breaker.cooldown_sec}
                readOnly={readOnly}
                onCommit={(v) => onNodeChange(to.id, { circuit_breaker: { ...breaker, cooldown_sec: Math.max(1, Number(v) || 15) } }, `${name} cooldown ${v} s`)}
              />
            </div>
          )}
          <Field
            id={`drain-${to.id}`}
            label="When this cable moves, let open requests finish for"
            type="number"
            unit="s"
            value={to.drain_timeout_sec ?? 30}
            readOnly={readOnly}
            onCommit={(v) => onNodeChange(to.id, { drain_timeout_sec: Math.max(0, Number(v) || 0) }, `${name} draining ${v} s`)}
          />
        </div>
      )}
      {!readOnly && (
        <button type="button" className="btn btn--danger self-start" onClick={onRemove}>
          <Unplug size={15} /> Remove cable
        </button>
      )}
    </div>
  );
}
