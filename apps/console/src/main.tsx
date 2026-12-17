import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { desktopBridge } from "./companion.ts";
import { followSystemTheme } from "./theme.ts";
import { prototypePausedBridge } from "./prototype-paused-queue/bridge.ts";
import { pausedPrototypeOn, PausedPrototypeSwitcher } from "./prototype-paused-queue/switcher.tsx";
import { PausedPrototypeStyle } from "./prototype-paused-queue/variants.tsx";
import "./index.css";
import "./console.css";

const root = document.getElementById("root");
if (root === null) throw new Error("the console's mount point is missing from index.html");

followSystemTheme();
const proto = pausedPrototypeOn();
const bridge = proto ? prototypePausedBridge() : desktopBridge();

createRoot(root).render(
  <StrictMode>
    {bridge === null ? <App surface="browser" /> : <App surface="companion" bridge={bridge} />}
    {proto ? (
      <>
        <PausedPrototypeStyle />
        <PausedPrototypeSwitcher />
      </>
    ) : null}
  </StrictMode>,
);
