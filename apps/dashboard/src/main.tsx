import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import "@fontsource-variable/mona-sans/wdth.css";
import "@fontsource-variable/martian-mono/wdth.css";
import "@xyflow/react/dist/base.css";
import "./globals.css";
import { router } from "./routes";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
