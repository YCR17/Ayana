export function PageHeader({
  title,
  actions,
  meta,
}: {
  title: React.ReactNode;
  actions?: React.ReactNode;
  meta?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 pb-10">
      <div className="min-w-0">
        <h1 className="text-h1">{title}</h1>
        {meta && <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-label text-muted">{meta}</div>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Figure({
  label,
  value,
  unit,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  unit?: string;
  tone?: "err" | "ok";
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-baseline gap-1.5">
        <span className={`figure text-stat ${tone === "err" ? "text-err" : ""}`}>{value}</span>
        {unit && <span className="text-[14px] text-muted">{unit}</span>}
      </div>
      <span className="text-label text-muted">{label}</span>
    </div>
  );
}
