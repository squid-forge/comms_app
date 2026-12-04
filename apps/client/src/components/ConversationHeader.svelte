<script lang="ts">
  import {
    emptyInfrastructureMetrics,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import ConnectionIndicator from "./ConnectionIndicator.svelte";
  import type { Notice } from "../lib/types";
  import Icon from "./Icon.svelte";
  import appIcon from "../../src-tauri/icons/64x64.png";

  export let infrastructureMetrics: InfrastructureMetricsView =
    emptyInfrastructureMetrics();
  export let peerLabel = "Not paired";
  export let pairingId = "";
  export let peerVerified = false;
  export let peerStatus = "";
  export let peerActionsReady = false;
  export let notice: Notice = null;
  export let contactsOpen = false;
  export let settingsOpen = false;
  export let conversationBusy = false;
  export let storageConfigured = false;
  export let hasMessages = false;
  export let callLive = false;
  export let callBusy = false;
  export let ondismissnotice: () => void = () => {};
  export let ontogglecontacts: () => void = () => {};
  export let ontogglesettings: () => void = () => {};
  export let onsaveconversation: () => void | Promise<unknown> = () => {};
  export let onstartcall: () => void | Promise<unknown> = () => {};

  $: peerInitial = [...peerLabel.trim()][0]?.toLocaleUpperCase() || "?";
</script>

<header class="conversation-head">
  <div class="titlebar-identity">
    <span class="peer-avatar" aria-hidden="true">{peerInitial}</span>
    <div class="conversation-title">
      <h1><bdi>{peerLabel}</bdi></h1>
      <p class="muted">
        <span
          class:verified={peerVerified}
          class="trust-state-dot"
          aria-hidden="true"
        ></span>
        <span class="peer-status-copy">
          {pairingId ? peerStatus : "Add a contact to start messaging"}
        </span>
        {#if pairingId}
          <span
            class:verified={peerVerified}
            class="trust-pill"
            title={peerVerified ? "Identity verified" : "Identity not verified"}
          >
            <Icon name="shield" size={12} /><span class="trust-copy">
              {peerVerified ? "Verified" : "Verify contact"}
            </span>
          </span>
        {/if}
      </p>
    </div>
  </div>

  {#if notice}
    <output
      class={`notice titlebar-notice ${notice.level}`}
      role={notice.level === "error" ? "alert" : "status"}
    >
      <span>{notice.message}</span><button
        class="notice-dismiss"
        aria-label="Dismiss notification"
        title="Dismiss"
        onclick={ondismissnotice}
      >
        <Icon name="close" size={14} />
      </button>
    </output>
  {/if}

  <ConnectionIndicator metrics={infrastructureMetrics} />

  <div class="conversation-actions">
    <button
      class="toolbar-button icon-label"
      disabled={!peerActionsReady ||
        conversationBusy ||
        !storageConfigured ||
        !hasMessages}
      aria-label={conversationBusy ? "Saving history" : "Save history"}
      title={!storageConfigured
        ? "Encrypted saving is not configured for this app"
        : "Save history with encryption"}
      onclick={onsaveconversation}
    >
      <Icon name="save" /><span class="control-label">Save history</span>
    </button>
    {#if !callLive}
      <button
        class="call-button presentation-launch icon-label"
        disabled={!peerActionsReady || callBusy}
        aria-label={callBusy
          ? "Sending presentation request"
          : "Send presentation request"}
        title={callBusy
          ? "Sending presentation request"
          : "Invite your contact to a presentation"}
        onclick={onstartcall}
      >
        <Icon name="monitor" /><span class="control-label">
          {callBusy ? "Inviting…" : "Invite to present"}
        </span>
      </button>
    {/if}
    <nav class="workspace-navigation" aria-label="Workspace">
      <button
        id="conversation-contacts-toggle"
        class="toolbar-button workspace-toggle icon-label"
        class:active={contactsOpen}
        aria-expanded={contactsOpen}
        aria-controls="contacts-sidebar"
        aria-label={contactsOpen ? "Close contacts" : "Open contacts"}
        title={contactsOpen ? "Close contacts" : "Open contacts"}
        onclick={ontogglecontacts}
      >
        <Icon name="contacts" /><span class="control-label">Contacts</span>
      </button>
      <button
        id="conversation-settings-toggle"
        class="toolbar-button workspace-toggle icon-label"
        class:active={settingsOpen}
        aria-expanded={settingsOpen}
        aria-controls="settings-sidebar"
        aria-label={settingsOpen ? "Close settings" : "Open settings"}
        title={settingsOpen ? "Close settings" : "Open settings"}
        onclick={ontogglesettings}
      >
        <Icon name="settings" /><span class="control-label">Settings</span>
      </button>
    </nav>
    <span class="titlebar-app-mark">
      <img src={appIcon} alt="Secure Comms" width="36" height="36" />
    </span>
  </div>
</header>
