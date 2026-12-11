<script lang="ts">
  import type { PlatformInfo } from "../lib/types";
  import Icon from "./Icon.svelte";
  import BackgroundMessagingSettings from "./BackgroundMessagingSettings.svelte";

  export let storageLabel = "";
  export let platform: PlatformInfo | null = null;
  export let busy = "";
  export let onchoose: () => void | Promise<unknown> = () => {};
  export let onclear: () => void | Promise<unknown> = () => {};
</script>

<div class="status-card">
  <div class="status-row">
    <span>Storage</span><strong>{storageLabel}</strong>
  </div>
  {#if platform?.storage?.directoryScoped}
    <div class="status-row">
      <span>Android folder</span>
      <strong>
        {platform.storage.configured
          ? platform.storage.label || "Selected"
          : "Not selected"}
      </strong>
    </div>
  {/if}
</div>
{#if platform?.storage?.directoryScoped}
  <BackgroundMessagingSettings />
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
        <Icon name="unlink" />{busy === "clear" ? "Removing…" : "Remove access"}
      </button>
    {/if}
  </div>
{/if}

<style>
  .status-card {
    padding: 1px 10px;
    border: 1px solid var(--line-subtle);
    border-radius: 12px;
    background: color-mix(in srgb, var(--soft) 55%, transparent);
  }

  .status-card .status-row:last-child {
    border-bottom: 0;
  }
</style>
