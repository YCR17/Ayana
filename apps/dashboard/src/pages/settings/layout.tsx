import { Outlet } from "react-router-dom";
import { SettingsNav } from "@/components/settings/settings-nav";

export default function SettingsLayout() {
  return (
    <div className="page max-w-[1320px]">
      <h1 className="text-h1">Settings</h1>
      <div className="mt-8 grid items-start gap-6 lg:grid-cols-[220px_minmax(0,1fr)]">
        <SettingsNav />
        <div className="flex min-w-0 flex-col gap-4">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
