<script lang="ts">
  import { onMount } from "svelte";
  import { androidBackgroundMessaging } from "../platform/tauri";

  let enabled = false;
  let busy = true;
  let error = "";
  let alive = true;
  onMount(() => {
    void androidBackgroundMessaging()
      .then((state) => {
        if (alive) enabled = state.enabled;
      })
      .catch(() => {
        if (alive)
          error =
            "Background messaging controls are unavailable. Try reopening Settings.";
      })
      .finally(() => {
        if (alive) busy = false;
      });
    return () => {
      alive = false;
    };
  });

  async function toggle() {
    busy = true;
    error = "";
    try {
      const state = await androidBackgroundMessaging(!enabled);
      if (alive) enabled = state.enabled;
    } catch (failure) {
      if (alive)
        error =
          failure instanceof Error
            ? failure.message
            : "Background messaging could not be changed. Try again.";
    } finally {
      if (alive) busy = false;
    }
  }
</script>

<div class="status-row">
  <span>Background messaging</span><strong>
    {enabled ? "Running" : "Off"}
  </strong>
</div>
<p class="settings-description">
  Receive messages while the app is in the background. Select Close in the
  notification to stop the app.
</p>
<div class="settings-actions">
  <button disabled={busy} onclick={toggle}>
    {busy
      ? "Updating…"
      : enabled
        ? "Turn off background messaging"
        : "Enable background messaging"}
  </button>
</div>
{#if error}<p role="alert">{error}</p>{/if}
