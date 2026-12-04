"use client";

import { useEffect } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/format";

/** One detail surface for every page: slides over the content from the right. */
export function Drawer({
  open,
  onClose,
  title,
  sub,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  sub?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [open, onClose]);

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className={cn("fixed inset-0 z-30 bg-ink/10 transition-opacity duration-200", open ? "opacity-100" : "pointer-events-none opacity-0")}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : "Details"}
        inert={!open}
        className={cn(
          "fixed inset-y-0 right-0 z-40 flex w-full max-w-[520px] flex-col bg-bg shadow-[-24px_0_48px_rgba(17,17,17,0.06)] transition-transform duration-200 ease-[cubic-bezier(.2,.8,.2,1)]",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
        <div className="flex items-start gap-3 px-6 pt-6 pb-5 md:px-8">
          <div className="min-w-0 flex-1">
            <h2 className="display text-[22px] leading-tight">{title}</h2>
            {sub && <div className="mt-1.5 text-[13px] text-muted">{sub}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="btn btn--quiet -mt-1 -mr-2 size-10 px-0">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 md:px-8">{children}</div>
        {footer && <div className="border-t border-line px-6 py-4 md:px-8">{footer}</div>}
      </aside>
    </>
  );
}
