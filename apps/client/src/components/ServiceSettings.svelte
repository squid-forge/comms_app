<script lang="ts">
  import type { PlatformInfo } from "../lib/types";
  import Icon from "./Icon.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";
  import BackgroundMessagingSettings from "./BackgroundMessagingSettings.svelte";

  export let statusOk = false;
  export let statusLabel = "";
  export let storageLabel = "";
  export let platform: PlatformInfo | null = null;
  export let busy = "";
  export let onchoose: () => void | Promise<unknown> = () => {};
  export let onclear: () => void | Promise<unknown> = () => {};
</script>

<SettingsGroup
  eyebrow="Runtime"
  title="Service and storage"
  description={statusLabel}
  icon="activity"
  tone="runtime"
>
  <div class="status-row">
    <span>Local service</span><strong class:ok={statusOk}>{statusLabel}</strong>
  </div>
  <div class="status-row">
    <span>Storage</span><strong>{storageLabel}</strong>
  </div>
  {#if platform?.storage?.directoryScoped}
    <BackgroundMessagingSettings />
    <div class="status-row">
      <span>Android folder</span>
      <strong>
        {platform.storage.configured
          ? platform.storage.label || "Selected"
          : "Not selected"}
      </strong>
    </div>
    <div class="settings-actions">
      <button class="icon-label" disabled={Boolean(busy)} onclick={onchoose}>
        <Icon name="folder" />{busy === "choose"
          ? "Opening…"
          : platform.storage.configured
            ? "Change folder"
            : "Choose folder"}
      </button>
      {#if platform.storage.configured}
        <button
          class="ghost icon-label"
          disabled={Boolean(busy)}
          onclick={onclear}
        >
          <Icon name="unlink" />{busy === "clear"
            ? "Removing…"
            : "Remove access"}
        </button>
      {/if}
    </div>
  {/if}
</SettingsGroup>
