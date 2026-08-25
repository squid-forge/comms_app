import { mount } from "svelte";
import App from "./App.svelte";
import { settleWithin } from "./lib/bootstrapDeadline.js";
import { exchangeBootstrapSession } from "./lib/authBootstrap.js";
import { recoverNativeSession } from "./lib/nativeSessionRecovery.js";
import { tauriIssueBootstrap } from "./platform/tauri.js";
import "./styles.css";
import "./message-content.css";
import "./media.css";
import "./sidebars.css";
import "./interactions.css";
import "./appearance.css";

async function start() {
  await exchangeBootstrapSession();
  const target = document.getElementById("app");
  if (!target) throw new Error("The application mount point is unavailable.");
  target.replaceChildren();
  mount(App, { target });
}

void start().catch((error) => {
  const target = document.getElementById("app");
  if (!target) return;
  const panel = document.createElement("section");
  panel.className = "startup-failure";
  const message = document.createElement("p");
  message.setAttribute("role", "alert");
  message.textContent =
    error instanceof Error
      ? error.message
      : "The local session could not be started.";
  const retry = document.createElement("button");
  retry.className = "primary";
  retry.type = "button";
  retry.textContent = "Retry secure local service";
  retry.onclick = async () => {
    retry.disabled = true;
    retry.textContent = "Requesting a fresh local session…";
    const recovery = await settleWithin(
      recoverNativeSession(tauriIssueBootstrap, (url) =>
        window.location.replace(url),
      ).catch(() => false),
      5_000,
    );
    if ("value" in recovery && recovery.value) return;
    message.textContent =
      "A fresh local session could not be requested. Restart Comms App and try again.";
    retry.disabled = false;
    retry.textContent = "Retry secure local service";
  };
  panel.append(message, retry);
  target.replaceChildren(panel);
});
