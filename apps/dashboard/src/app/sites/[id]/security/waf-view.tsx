"use client";

import { useState } from "react";
import { Check, Plus, Trash2 } from "lucide-react";
import { attackCountries, wafEvents, wafRules } from "@/lib/mock";
import type { Domain, WafMode } from "@/lib/types";
import { apiEnabled } from "@/lib/api";
import { cn, fmtInt } from "@/lib/format";
import { Drawer } from "@/components/ui/drawer";
import { Switch } from "@/components/ui/switch";
import { BarList, Donut, StatTile, Tile } from "@/components/charts/kit";
import { cats, WafLive } from "./waf-live";

// Share of each attack type today (all of them, not only the latest matches).
const mixToday = [
  { name: "SQLi", value: 46 },
  { name: "XSS", value: 24 },
  { name: "LFI", value: 14 },
  { name: "RCE", value: 6 },
  { name: "Protocol", value: 10 },
];

const pos = (t: string) => {
  const [, m, s] = t.split(":").map(Number);
  return ((m * 60 + s) / (30 * 60)) * 100;
};

type Rule = { id: string; kind: string; target: string; hits: number };

function AddRule({ onAdd }: { onAdd: (r: Rule) => void }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState("Block country");
  const [target, setTarget] = useState("");
  const [error, setError] = useState<string | null>(null);

  const hint: Record<string, string> = {
    "Block country": "Two-letter codes, like RU, CN",
    "Block IP": "An address or range, like 45.148.10.0/24",
    "Block network": "An ASN, like AS14061",
    "Allow on path": "A path the firewall should trust, like /api/editor",
  };

  return (
    <>
      <button type="button" className="btn btn--primary" onClick={() => setOpen(true)}>
        <Plus size={16} /> Add rule
      </button>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        title="Add a firewall rule"
        footer={
          <button type="submit" form="add-rule" className="btn btn--primary">
            Add rule
          </button>
        }
      >
        <form
          id="add-rule"
          noValidate
          className="flex flex-col gap-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (!target.trim()) return setError("Write what this rule applies to");
            onAdd({ id: `r${Date.now()}`, kind, target: target.trim(), hits: 0 });
            setTarget("");
            setOpen(false);
          }}
        >
          <div className="field">
            <label htmlFor="rule-kind">Rule</label>
            <select id="rule-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
              {Object.keys(hint).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="rule-target">Applies to</label>
            <input
              id="rule-target"
              className="input"
              value={target}
              placeholder={hint[kind]}
              aria-invalid={!!error}
              aria-describedby={error ? "rule-err" : undefined}
              onChange={(e) => {
                setTarget(e.target.value);
                setError(null);
              }}
            />
            {error && (
              <p id="rule-err" className="text-[13px] text-err">
                {error}
              </p>
            )}
          </div>
        </form>
      </Drawer>
    </>
  );
}

export function WafView({ domain }: { domain: Domain }) {
  if (apiEnabled && domain.raw) return <WafLive domain={domain} />;
  return <WafSample domain={domain} />;
}

function WafSample({ domain }: { domain: Domain }) {
  const domainId = domain.id;
  const [mode, setMode] = useState<WafMode>(domain.pipeline.waf.mode);
  const [selected, setSelected] = useState<string | null>(null);
  const [allowed, setAllowed] = useState<Set<string>>(new Set());
  const [rules, setRules] = useState<Rule[]>(domainId === "app" ? wafRules : []);
  const events = wafEvents.filter((e) => e.host === domain.host);
  const ev = events.find((e) => e.id === selected);
  const blockedSeries = domain.stats.series.map((v, i) => Math.round(v / 6 + ((i * 11) % 9)));

  return (
    <div className="page max-w-[1320px]">
      <h2 className="sr-only">Security</h2>

      <div className="flex flex-wrap items-center justify-between gap-4 pb-6">
        <label className="flex items-center gap-3">
          <Switch checked={mode === "prevention"} label="Block attacks" onChange={(v) => setMode(v ? "prevention" : "detection")} />
          <span className="text-[15px] font-medium">{mode === "prevention" ? "Blocking attacks" : "Watching only, nobody is blocked"}</span>
        </label>
        <AddRule onAdd={(r) => setRules((rs) => [r, ...rs])} />
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-[1fr_1.2fr_1fr]">
        <StatTile label="Attacks stopped today" value={fmtInt(domain.waf_blocked_24h)} delta={{ text: "−3%", good: true }} data={blockedSeries} color="var(--err)" />
        <Tile title="What they tried">
          <Donut parts={mixToday.map((m) => ({ name: cats[m.name].word, value: m.value, color: cats[m.name].color }))} center={`${mixToday[0].value}%`} sub="SQL injection" size={132} />
        </Tile>
        <Tile title="Where they came from" className="md:col-span-2 xl:col-span-1">
          <BarList items={attackCountries} color="var(--err)" format={fmtInt} />
        </Tile>
      </div>

      {/* matches on a time strip: click one to open the rule debugger */}
      <Tile title="Matches in the last 30 minutes" className="mt-4">
        <div className="relative mt-2 h-20">
          <span aria-hidden className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
          {events.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => setSelected(e.id)}
              aria-label={`${e.rule_msg} on ${e.path}`}
              className="tip absolute top-1/2 grid h-14 w-6 -translate-x-1/2 -translate-y-1/2 place-items-center"
              style={{ left: `${pos(e.time)}%` }}
            >
              <span className={cn("block h-12 w-[6px] rounded-full transition-transform duration-150 hover:scale-y-110", e.action !== "blocked" && "opacity-40")} style={{ background: cats[e.category].color }} />
              <span className="tip__body">
                {cats[e.category].word} · {e.path}
              </span>
            </button>
          ))}
          {events.length === 0 && <p className="absolute inset-0 grid place-items-center text-muted">Nothing matched</p>}
        </div>
        <div className="num flex justify-between text-[12px] text-faint">
          <span>14:00</span>
          <span>14:15</span>
          <span>14:30</span>
        </div>
      </Tile>

      <Tile title={`Your rules · ${rules.length}`} className="mt-4">
        {rules.length === 0 ? (
          <p className="py-6 text-muted">Only the OWASP core rules run here.</p>
        ) : (
          <ul>
            {rules.map((r) => (
              <li key={r.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-4 border-b border-line py-3 last:border-0">
                <span className="min-w-0">
                  <span className="block font-medium">{r.kind}</span>
                  <span className="block truncate text-[13px] text-muted">{r.target}</span>
                </span>
                <span className="num text-[13px] text-ink-2">{fmtInt(r.hits)} hits</span>
                <button type="button" aria-label={`Remove ${r.kind} ${r.target}`} className="btn btn--quiet size-9 px-0 text-muted" onClick={() => setRules((rs) => rs.filter((x) => x.id !== r.id))}>
                  <Trash2 size={15} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Tile>

      <Drawer
        open={!!ev}
        onClose={() => setSelected(null)}
        title={ev ? cats[ev.category].word : ""}
        sub={ev ? `${ev.host}${ev.path} · ${ev.client_ip} (${ev.country}) · rule ${ev.rule_id}` : undefined}
        footer={
          ev &&
          (allowed.has(ev.id) ? (
            <p className="flex items-center gap-2 text-ok">
              <Check size={16} /> Allowed on {ev.path}
            </p>
          ) : (
            <button type="button" className="btn btn--primary" onClick={() => setAllowed((s) => new Set(s).add(ev.id))}>
              Not an attack · allow on {ev.path}
            </button>
          ))
        }
      >
        {ev && (
          <pre className="code code--err">
            {ev.payload.slice(0, ev.match.start)}
            <mark className="bg-err-soft text-err">{ev.payload.slice(ev.match.start, ev.match.end)}</mark>
            {ev.payload.slice(ev.match.end)}
          </pre>
        )}
      </Drawer>
    </div>
  );
}
