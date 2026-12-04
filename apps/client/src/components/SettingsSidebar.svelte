<script lang="ts">
  import AppearanceSettings from "./AppearanceSettings.svelte";
  import ConnectionMetricsSettings from "./ConnectionMetricsSettings.svelte";
  import DiagnosticsSettings from "./DiagnosticsSettings.svelte";
  import Icon from "./Icon.svelte";
  import IdentitySettings from "./IdentitySettings.svelte";
  import PrivacySettings from "./PrivacySettings.svelte";
  import ServiceSettings from "./ServiceSettings.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";
  import SessionCheckpointSettings from "./SessionCheckpointSettings.svelte";
  import {
    DEFAULT_APPEARANCE,
    type Accent,
    type ContrastMode,
    type ThemeMode,
    type UiScale,
  } from "../lib/appearance";
  import {
    emptyInfrastructureMetrics,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import type { PlatformInfo } from "../lib/types";
  import { focusWhenActive, handleDrawerKeydown } from "../lib/drawerKeyboard";
  import type { UiLogEntry } from "../lib/uiDiagnostics";

  export let localStatusOk = false;
  export let localStatusLabel = "";
  export let localServiceState = "starting";
  export let identityName = "";
  export let identityBusy = false;
  export let storageLabel = "";
  export let platform: PlatformInfo | null = null;
  export let storageBusy = "";
  export let themeMode: ThemeMode = DEFAULT_APPEARANCE.theme;
  export let accent: Accent = DEFAULT_APPEARANCE.accent;
  export let customBase = "";
  export let customAccent = "";
  export let contrastMode: ContrastMode = DEFAULT_APPEARANCE.contrast;
  export let uiScale: UiScale = DEFAULT_APPEARANCE.scale;
  export let removeFileMetadata = true;
  export let entries: UiLogEntry[] = [];
  export let hasConversation = false;
  export let canClearBoth = false;
  export let conversationClearBusy: "" | "local" | "both" = "";
  export let unpairBusy = false;
  export let infrastructureMetrics: InfrastructureMetricsView =
    emptyInfrastructureMetrics();

  export let onsaveidentity: () => boolean | Promise<boolean> = () => false;
  export let onchoosedirectory: () => void | Promise<unknown> = () => {};
  export let oncleardirectory: () => void | Promise<unknown> = () => {};
  export let onappearancechange: () => void = () => {};
  export let onfileprivacychange: () => void = () => {};
  export let onclearlocalchat: () => void | Promise<unknown> = () => {};
  export let onclearbothchat: () => void | Promise<unknown> = () => {};
  export let onclearkeys: () => void | Promise<unknown> = () => {};
  export let onendsession: (() => Promise<void>) | undefined = undefined;
  export let endingSession = false;
  export let onclear: () => void = () => {};
  export let oncopylogs: () => void = () => {};
  export let onclose: () => void = () => {};
  export let drawerMode = false;

  let sidebar: HTMLElement;

  $: serviceStateLabel =
    localServiceState === "starting"
      ? "Starting"
      : localStatusOk
        ? "Ready"
        : "Offline";

  function handleKeydown(event: KeyboardEvent) {
    handleDrawerKeydown(event, drawerMode, sidebar, onclose);
  }
</script>

<aside
  bind:this={sidebar}
  use:focusWhenActive={drawerMode}
  class="conversation-sidebar settings-sidebar panel"
  id="settings-sidebar"
  tabindex="-1"
  role={drawerMode ? "dialog" : undefined}
  aria-modal={drawerMode ? "true" : undefined}
  aria-label="Settings"
  onkeydown={handleKeydown}
>
  <header class="sidebar-head">
    <div class="settings-title">
      <span class="settings-title-icon" aria-hidden="true">
        <Icon name="settings" size={17} />
      </span>
      <div>
        <h2>Settings</h2>
        <p>Preferences for this device</p>
      </div>
    </div>
    <div class="settings-head-actions">
      <span
        class:ok={localStatusOk}
        class="settings-service-state"
        role="status"
        aria-label={localStatusLabel || serviceStateLabel}
        title={localStatusLabel || serviceStateLabel}
      >
        <span aria-hidden="true"></span>{serviceStateLabel}
      </span>
      <button
        class="sidebar-close ghost"
        aria-label="Close settings"
        title="Close settings"
        onclick={onclose}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  </header>

  <div class="settings-scroll">
    <IdentitySettings
      bind:name={identityName}
      busy={identityBusy}
      connected={localServiceState === "connected"}
      onsave={onsaveidentity}
    />

    <ServiceSettings
      statusOk={localStatusOk}
      statusLabel={localStatusLabel}
      {storageLabel}
      {platform}
      busy={storageBusy}
      onchoose={onchoosedirectory}
      onclear={oncleardirectory}
    />

    <ConnectionMetricsSettings metrics={infrastructureMetrics} />

    <AppearanceSettings
      bind:themeMode
      bind:accent
      bind:customBase
      bind:customAccent
      bind:contrastMode
      bind:uiScale
      {onappearancechange}
    />

    <PrivacySettings
      bind:removeFileMetadata
      {hasConversation}
      {canClearBoth}
      clearBusy={conversationClearBusy}
      {unpairBusy}
      onprivacychange={onfileprivacychange}
      onclearlocal={onclearlocalchat}
      onclearboth={onclearbothchat}
      {onclearkeys}
    />

    <SessionCheckpointSettings
      android={platform?.family === "android"}
      {onendsession}
      {endingSession}
    />
    <DiagnosticsSettings {entries} oncopy={oncopylogs} {onclear} />

    <SettingsGroup
      eyebrow="About"
      title="Secure Comms"
      description="Private messaging and file sharing"
      icon="info"
      tone="about"
    >
      <div class="about-brand">
        <span class="brand-mark" aria-hidden="true">SC</span>
        <div>
          <h3>Secure Comms</h3>
          <span>Version 0.1 · Alpha</span>
        </div>
      </div>
    </SettingsGroup>
  </div>
</aside>
