"use client";

import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { initials, useSession } from "@/lib/session";
import { ProfileDetails } from "@/components/profile/details";
import { ProfilePassword } from "@/components/profile/password";
import { ProfileSessions } from "@/components/profile/sessions";
import { ProfileTokens } from "@/components/profile/tokens";

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString([], { day: "numeric", month: "long", year: "numeric" }) : "—");

export default function ProfilePage() {
  const me = useSession((s) => s.user);
  const logout = useSession((s) => s.logout);
  const router = useRouter();
  if (!me) return null;

  return (
    <div className="page max-w-[1100px]">
      <header className="flex flex-wrap items-center gap-5 pb-8">
        <span className="display grid size-20 place-items-center rounded-3xl bg-ink text-[28px] text-white">{initials(me.name)}</span>
        <div className="min-w-0 flex-1">
          <h1 className="text-h1 truncate">{me.name}</h1>
          <p className="mt-1 text-[14px] text-muted">
            @{me.username} · {me.email}
          </p>
          <p className="mt-0.5 text-[12.5px] text-faint">
            Member since {day(me.created_at)}
            {me.last_login ? ` · signed in ${day(me.last_login)}` : ""}
          </p>
        </div>
        <button type="button" className="btn btn--secondary" onClick={() => void logout().then(() => router.replace("/login"))}>
          <LogOut size={15} /> Sign out
        </button>
      </header>

      {/* Keyed by person, so the forms start from what is saved. */}
      <div key={me.id} className="grid items-start gap-4 lg:grid-cols-2">
        <ProfileDetails me={me} />
        <ProfilePassword />
        <ProfileSessions />
        <ProfileTokens />
      </div>
    </div>
  );
}
