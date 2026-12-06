import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/format";

export type TagCount = { name: string; count: number };

/** How many tags sit in the row; the rest are behind "+N". */
const IN_ROW = 4;
/** From this many tags in the list, it gets a box to search in. */
const SEARCH_FROM = 8;

/**
 * The tag buttons above the map. However many tags there are, the row stays short: the most used
 * few, the one that is picked (always in sight), and "+N" for the rest, which opens a list to
 * choose from (searchable once it is long).
 */
export function TagFilter({ tags, value, onChange }: { tags: TagCount[]; value: string | null; onChange: (tag: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const top = tags.slice(0, IN_ROW);
  const picked = value && !top.some((t) => t.name === value) ? tags.find((t) => t.name === value) : undefined;
  const row = picked ? [...top, picked] : top;
  const rest = tags.filter((t) => !row.some((r) => r.name === t.name));
  const term = q.trim().toLowerCase();
  const list = term ? rest.filter((t) => t.name.toLowerCase().includes(term)) : rest;
  const noun = (n: number) => `${n} ${n === 1 ? "service" : "services"}`;

  return (
    <div ref={box} className="relative">
      <div className="seg" role="group" aria-label="Filter by service tag">
        <button type="button" aria-pressed={!value} onClick={() => onChange(null)}>
          All
        </button>
        {row.map((t) => (
          <button key={t.name} type="button" aria-pressed={value === t.name} title={noun(t.count)} onClick={() => onChange(value === t.name ? null : t.name)}>
            {t.name}
          </button>
        ))}
        {rest.length > 0 && (
          <button type="button" aria-expanded={open} aria-label={`${rest.length} more tags`} onClick={() => setOpen((o) => !o)}>
            +{rest.length}
          </button>
        )}
      </div>
      {open && (
        <div className="absolute top-9 left-0 z-30 w-[240px] rounded-xl border border-line bg-bg p-1.5 shadow-[0_20px_48px_rgba(17,17,17,0.16)]">
          {rest.length >= SEARCH_FROM && (
            <input
              autoFocus
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Find a tag"
              aria-label="Find a tag"
              className="input mb-1 h-8 w-full text-[13px]"
            />
          )}
          <ul className="max-h-64 overflow-y-auto">
            {list.map((t) => (
              <li key={t.name}>
                <button
                  type="button"
                  className={cn("flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-surface")}
                  onClick={() => {
                    onChange(t.name);
                    setOpen(false);
                    setQ("");
                  }}
                >
                  <span className="min-w-0 truncate">{t.name}</span>
                  <span className="num shrink-0 text-[12px] text-muted">{t.count}</span>
                </button>
              </li>
            ))}
            {list.length === 0 && <li className="px-2.5 py-2 text-[13px] text-muted">No tag like that.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
