import { mount, unmount } from "svelte";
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
  const app = mount(App, {
    target,
    props: {
      onsessionend: async () => {
        await unmount(app);
        const panel = document.createElement("section");
        panel.className = "startup-failure";
        const title = document.createElement("h1");
        title.textContent = "Session ended";
        const message = document.createElement("p");
        message.textContent = "Reopen Secure Comms to start another session.";
        panel.append(title, message);
        target.replaceChildren(panel);
        document.title = title.textContent;
      },
    },
  });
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
      : "Your session could not start. Retry the connection.";
  const retry = document.createElement("button");
  retry.className = "primary";
  retry.type = "button";
  retry.textContent = "Retry connection";
  retry.onclick = async () => {
    retry.disabled = true;
    retry.textContent = "Renewing your session…";
    const recovery = await settleWithin(
      recoverNativeSession(tauriIssueBootstrap, (url) =>
        window.location.replace(url),
      ).catch(() => false),
      5_000,
    );
    if ("value" in recovery && recovery.value) return;
    message.textContent =
      "Your session could not be renewed. Restart Secure Comms and try again.";
    retry.disabled = false;
    retry.textContent = "Retry connection";
  };
  panel.append(message, retry);
  target.replaceChildren(panel);
});
