export function Logo({ invert, mark }: { invert?: boolean; mark?: boolean }) {
  const ground = invert ? "#ffffff" : "var(--ink)";
  const ink = invert ? "#141414" : "#ffffff";
  return (
    <span className="flex items-center gap-2.5">
      <svg width={mark ? 30 : 22} height={mark ? 30 : 22} viewBox="0 0 22 22" aria-hidden>
        <rect width="22" height="22" rx="6" fill={ground} />
        <path d="M5 11h4.5M9.5 11 13 7.2h4M9.5 11l3.5 3.8h4" stroke={ink} strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {!mark && <span className="display text-[17px]">Ayana</span>}
    </span>
  );
}
