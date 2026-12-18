"use client";

import { useState } from "react";
import { Link, useRouter } from "@/lib/nav";
import { ArrowLeft, HeartPulse, Plug, Server, Tags } from "lucide-react";
import { normalizeUrl, urlPattern, useServices } from "@/lib/services-store";
import type { ApiError } from "@/lib/api";
import { FormSection, FormSummary } from "@/components/ui/form-section";
import { BasicFields, ConnectionFields, emptyService, HealthFields, MetaFields, validateService, type ServiceDraft } from "@/components/services/service-fields";

export default function NewServicePage() {
  // Next keeps this page alive (hidden) after you leave it; a new key after each service added
  // means the next visit starts empty instead of showing the last one (and its test result).
  const [round, setRound] = useState(0);
  return <NewServiceForm key={round} onAdded={() => setRound((r) => r + 1)} />;
}

function NewServiceForm({ onAdded }: { onAdded: () => void }) {
  const router = useRouter();
  const items = useServices((s) => s.items);
  const add = useServices((s) => s.add);
  const [d, setD] = useState<ServiceDraft>(emptyService);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const set =(p: Partial<ServiceDraft>) => {
    setD((x) => ({ ...x, ...p }));
    setErrors((er) => Object.fromEntries(Object.entries(er).filter(([k]) => !(k in p))));
  };
  const props = { d, set, errors };
  const addr = urlPattern.test(d.url.trim()) ? normalizeUrl(d.url) : null;

  return (
    <form
      noValidate
      className="page max-w-[1320px]"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const errs = validateService(d, items.map((s) => s.name));
        setErrors(errs);
        if (Object.keys(errs).length) {
          document.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
          return;
        }
        setBusy(true);
        setSubmitErr(null);
        add({ ...d, url: normalizeUrl(d.url), host_header: d.host_header || undefined })
          .then(() => {
            router.push("/services");
            onAdded();
          })
          .catch((err: ApiError) => {
            setErrors(Object.fromEntries((err.problems ?? []).map((p) => [p.path, p.message])));
            setSubmitErr(err.message);
          })
          .finally(() => setBusy(false));
      }}
    >
      {submitErr && <p className="mb-4 rounded-xl bg-err-soft px-4 py-3 text-[13.5px] text-err">{submitErr}</p>}
      <Link href="/services" className="link inline-flex items-center gap-1.5 text-[13.5px] text-muted">
        <ArrowLeft size={15} /> Services
      </Link>
      <h1 className="mt-3 text-h1">Add a service</h1>

      <div className="mt-8 grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex flex-col gap-4">
          <FormSection n={1} icon={Server} title="Service" hint="A name and where it answers. On a VM, in Docker, on another server or at a partner: it only needs to speak HTTP.">
            <BasicFields {...props} />
          </FormSection>

          <FormSection n={2} icon={HeartPulse} title="Health check" hint="Ayana asks this path regularly and stops sending traffic while it fails.">
            <HealthFields {...props} />
          </FormSection>

          <FormSection n={3} icon={Plug} title="Connection" hint="Optional. Most services need nothing here.">
            <ConnectionFields {...props} />
          </FormSection>

          <FormSection n={4} icon={Tags} title="Labels" hint="Optional. Tags help you filter when the list grows.">
            <MetaFields {...props} />
          </FormSection>
        </div>

        <FormSummary
          heading="You are adding"
          title={d.name.trim() || "your service"}
          rows={[
            ["Address", addr ?? "Not set yet"],
            ["Health check", `${d.health_tcp ? "Port only" : d.health_path} every ${d.interval_s} s`],
            ["Gives up after", `${d.timeout_s} s`],
            ["Host header", d.host_header?.trim() || "Visitor’s"],
            ["Tags", d.tags.length ? d.tags.map((t) => `#${t}`).join(" ") : "None"],
          ]}
          submit="Add service"
          busy={busy}
          cancelHref="/services"
        />
      </div>
    </form>
  );
}
