import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { desktopBridge } from "./companion.ts";
import { followSystemTheme } from "./theme.ts";
import "./index.css";
import "./console.css";

const root = document.getElementById("root");
if (root === null) throw new Error("the console's mount point is missing from index.html");

followSystemTheme();
const bridge = desktopBridge();

createRoot(root).render(
  <StrictMode>
    {bridge === null ? <App surface="browser" /> : <App surface="companion" bridge={bridge} />}
  </StrictMode>,
);
