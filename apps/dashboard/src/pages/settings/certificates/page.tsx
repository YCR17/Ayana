"use client";

import { Link } from "@/lib/nav";
import { Card, Facts, FromEngine, SystemGate } from "@/components/settings/card";
import { useSystem } from "@/lib/system";

export default function CertificateSettingsPage() {
  const { data: s, error, live } = useSystem();
  return (
    <Card id="certs" title="Certificates" hint="How this edge gets HTTPS certificates for its sites.">
      <SystemGate error={error} ready={!!s}>
        {s && (
          <>
            <Facts
              rows={[
                { label: "HTTPS", value: s.https_on ? `On, at ${s.config.https}` : "Off: sites are served over plain HTTP only", flag: "-https" },
                {
                  label: "Certificate authorities",
                  value: !s.https_on ? "—" : s.config.acme_email ? "Let’s Encrypt, then ZeroSSL if it fails" : "Let’s Encrypt",
                  flag: "-acme-email adds ZeroSSL",
                },
                { label: "Email for expiry notices", value: s.config.acme_email || "None", flag: "-acme-email" },
                { label: "Certificates and keys kept in", value: s.config.data, flag: "-data" },
              ]}
            />
            <p className="text-[13px] text-muted">
              Names the internet can’t reach (localhost, private addresses) get a certificate from the edge’s own CA. Each site’s certificate and renewal date are on its page in{" "}
              <Link href="/sites" className="underline underline-offset-2 hover:text-ink">
                Sites
              </Link>
              .
            </p>
            <FromEngine live={live} />
          </>
        )}
      </SystemGate>
    </Card>
  );
}
