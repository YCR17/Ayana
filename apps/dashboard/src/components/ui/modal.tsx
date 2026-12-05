"use client";

import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/lib/format";

// True once in the browser: the modal goes into <body> only after hydration (the server has
// no document), so the HTML React hydrates matches what the server sent.
const noop = () => () => {};
const useInBrowser = () =>
  useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );

/**
 * The one detail surface for every page: a dialog in the middle of the screen over a dimmed
 * page. Escape, the backdrop and the close button close it; the page behind doesn't scroll.
 */
export function ModalFrame({
  open,
  onClose,
  label,
  size = "md",
  children,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  /** md for forms and details, lg for side-by-side content (request bodies, diffs) */
  size?: "md" | "lg";
  children: React.ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", esc);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  const inBrowser = useInBrowser();
  if (!inBrowser) return null;
  // In <body>, above the sidebar and top bar: inside the page it would share their stacking
  // and the sidebar would cover its left edge.
  return createPortal(
    <div
      className={cn("fixed inset-0 z-[60] grid place-items-center p-3 transition-opacity duration-200 sm:p-6", open ? "opacity-100" : "pointer-events-none opacity-0")}
      inert={!open}
    >
      <div aria-hidden onClick={onClose} className="absolute inset-0 bg-ink/25" />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={cn(
          "relative flex max-h-[min(88vh,860px)] w-full flex-col overflow-hidden rounded-2xl bg-bg shadow-[0_24px_64px_rgba(17,17,17,0.22)] transition-transform duration-200 ease-[cubic-bezier(.2,.8,.2,1)]",
          size === "lg" ? "max-w-[860px]" : "max-w-[560px]",
          open ? "scale-100" : "scale-[0.97]",
        )}
      >
        {children}
      </section>
    </div>,
    document.body,
  );
}

/** A modal with a title, a scrolling body and an optional footer of actions. */
export function Modal({
  open,
  onClose,
  title,
  sub,
  size,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  sub?: React.ReactNode;
  size?: "md" | "lg";
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <ModalFrame open={open} onClose={onClose} label={typeof title === "string" && title ? title : "Details"} size={size}>
      <div className="flex items-start gap-3 px-6 pt-6 pb-5 md:px-8">
        <div className="min-w-0 flex-1">
          <h2 className="display text-[22px] leading-tight break-words">{title}</h2>
          {sub && <div className="mt-1.5 text-[13px] text-muted">{sub}</div>}
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="btn btn--quiet -mt-1 -mr-2 size-10 shrink-0 px-0">
          <X size={18} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 md:px-8">{children}</div>
      {footer && <div className="border-t border-line px-6 py-4 md:px-8">{footer}</div>}
    </ModalFrame>
  );
}
