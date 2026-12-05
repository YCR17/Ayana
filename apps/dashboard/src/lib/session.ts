"use client";

/*
  Who is signed in. With the API on, the edge decides (POST /v1/auth/login, /v1/auth/setup);
  the session token lives in this browser and goes out as "Authorization: Bearer …".
  Without the API, a sample person, so the screens can be tried.
*/

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { api, apiEnabled, setApiToken, whenSignedOut } from "./api";

export interface Me {
  id: string;
  username: string;
  email: string;
  name: string;
  created_at: string;
  last_login?: string;
}

/** "offline": the API did not answer at all, so whether anyone exists is unknown. */
type Status = "unknown" | "setup" | "signed-out" | "signed-in" | "offline";

type AuthReply = { token: string; user: Me };

export const sampleUser: Me = { id: "usr_sample", username: "rina", email: "rina@team.example", name: "Rina", created_at: "2026-09-01T08:00:00Z" };

export const useSession = create<{
  token: string;
  user: Me | null;
  status: Status;
  /** why the edge could not be asked, when status is "offline" */
  problem: string;
  /** ask the edge whether anyone is signed in, or whether it needs its first account */
  check: () => Promise<void>;
  login: (login: string, password: string) => Promise<void>;
  setup: (p: { name: string; username: string; email: string; password: string }) => Promise<void>;
  logout: () => Promise<void>;
  setUser: (u: Me) => void;
  /** the edge said the session is over */
  expire: () => void;
}>()(
  persist(
    (set, get) => ({
      token: "",
      user: null,
      status: "unknown",
      problem: "",

      check: async () => {
        if (!apiEnabled) {
          set({ status: get().user ? "signed-in" : "signed-out" });
          return;
        }
        setApiToken(get().token);
        try {
          const s = await api.get<{ setup_needed: boolean; signed_in: boolean; user?: Me }>("/v1/auth/status");
          if (s.setup_needed && !s.signed_in) set({ status: "setup", user: null, token: "" });
          else if (s.signed_in) set({ status: "signed-in", user: s.user ?? get().user });
          else set({ status: "signed-out", user: null, token: "" });
        } catch (e) {
          // Signed in before: keep going; the pages say the edge is not answering. Otherwise
          // say so on the sign-in page, instead of a form that can't work (and that hides a
          // first install that still needs its account).
          if (get().token) set({ status: "signed-in", problem: "" });
          else set({ status: "offline", problem: e instanceof Error ? e.message : String(e) });
        }
      },

      login: async (login, password) => {
        if (!apiEnabled) {
          const l = login.trim() || sampleUser.username;
          set({ status: "signed-in", user: { ...sampleUser, ...(l.includes("@") ? { email: l } : { username: l }) } });
          return;
        }
        const r = await api.post<AuthReply>("/v1/auth/login", { login, password });
        setApiToken(r.token);
        set({ token: r.token, user: r.user, status: "signed-in" });
      },

      setup: async (p) => {
        if (!apiEnabled) {
          set({ status: "signed-in", user: { ...sampleUser, name: p.name, username: p.username, email: p.email } });
          return;
        }
        const r = await api.post<AuthReply>("/v1/auth/setup", p);
        setApiToken(r.token);
        set({ token: r.token, user: r.user, status: "signed-in" });
      },

      logout: async () => {
        if (apiEnabled) await api.post("/v1/auth/logout").catch(() => {});
        setApiToken("");
        set({ token: "", user: null, status: "signed-out" });
      },

      setUser: (u) => set({ user: u }),

      expire: () => {
        setApiToken("");
        set({ token: "", user: null, status: "signed-out" });
      },
    }),
    { name: "ayana-session", skipHydration: true, partialize: (s) => ({ token: s.token, user: s.user }) },
  ),
);

whenSignedOut(() => useSession.getState().expire());

export const initials = (name?: string) =>
  (name ?? "?")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("") || "?";

export const usernameRe = /^[a-z0-9][a-z0-9._-]{2,31}$/;
