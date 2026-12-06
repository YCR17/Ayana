import { Suspense } from "react";
import { LoginView } from "./login-view";

export default function LoginPage() {
  // ?next=/where/they/were reads the URL on the client, so it waits in a Suspense boundary.
  return (
    <Suspense fallback={<div className="min-h-screen" />}>
      <LoginView />
    </Suspense>
  );
}
