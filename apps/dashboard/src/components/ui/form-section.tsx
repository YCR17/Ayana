import type { LucideIcon } from "lucide-react";

/** One numbered part of a long form: icon, title and hint on the left, fields on the right. */
export function FormSection({ n, icon: Icon, title, hint, children }: { n: number; icon: LucideIcon; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="tile grid gap-6 md:grid-cols-[220px_minmax(0,1fr)] md:gap-10" aria-labelledby={`s${n}`}>
      <div>
        <span className="grid size-10 place-items-center rounded-xl bg-ink text-white">
          <Icon size={18} strokeWidth={1.6} />
        </span>
        <h2 id={`s${n}`} className="mt-4 text-[17px] font-medium">
          {title}
        </h2>
        {hint && <p className="mt-1.5 text-[13.5px] text-muted">{hint}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-5">{children}</div>
    </section>
  );
}

/** The dark, sticky summary beside a long form, with its submit button. */
export function FormSummary({ heading, title, rows, submit, cancelHref, busy }: { heading: string; title: string; rows: [string, React.ReactNode][]; submit: string; cancelHref: string; busy?: boolean }) {
  return (
    <aside className="tile sticky top-[calc(var(--topbar)+24px)] flex flex-col gap-5 bg-ink text-white">
      <h2 className="text-[15px] font-medium text-white/70">{heading}</h2>
      <p className="display text-[22px] break-all">{title}</p>
      <dl className="flex flex-col gap-3 text-[13.5px]">
        {rows.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[100px_minmax(0,1fr)] gap-3">
            <dt className="text-white/55">{k}</dt>
            <dd className="break-words">{v}</dd>
          </div>
        ))}
      </dl>
      <button type="submit" disabled={busy} aria-busy={busy} className="btn h-11 bg-white text-ink hover:bg-white/90">
        {submit}
      </button>
      <a href={cancelHref} className="text-center text-[13.5px] text-white/60 transition-colors hover:text-white">
        Cancel
      </a>
    </aside>
  );
}
