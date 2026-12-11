<script lang="ts">
  import {
    emptyInfrastructureMetrics,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import {
    CONNECTION_INDICATOR_KEY,
    persistConnectionIndicatorHidden,
    readConnectionIndicatorHidden,
  } from "../lib/uiLayout";
  import ConnectionIndicator from "./ConnectionIndicator.svelte";
  import { avatarHue } from "../lib/contacts";
  import Icon from "./Icon.svelte";

  export let infrastructureMetrics: InfrastructureMetricsView =
    emptyInfrastructureMetrics();
  export let peerLabel = "Not paired";
  export let pairingId = "";
  export let peerVerified = false;
  export let peerStatus = "";
  export let peerActionsReady = false;
  export let contactsOpen = false;
  export let settingsOpen = false;
  export let conversationBusy = false;
  export let storageConfigured = false;
  export let hasMessages = false;
  export let callLive = false;
  export let callBusy = false;
  export let ontogglecontacts: () => void = () => {};
  export let ontogglesettings: () => void = () => {};
  export let onsaveconversation: () => void | Promise<unknown> = () => {};
  export let onstartcall: () => void | Promise<unknown> = () => {};
  export let onpeerdetails: (() => void) | null = null;

  // The connection-speed readout suits some workflows and not others, so it
  // stays hideable and remembers the choice on this device.
  let connectionIndicatorHidden = readConnectionIndicatorHidden(
    typeof localStorage === "undefined"
      ? null
      : localStorage.getItem(CONNECTION_INDICATOR_KEY),
  );

  function setConnectionIndicatorHidden(hidden: boolean) {
    connectionIndicatorHidden = hidden;
    if (typeof localStorage !== "undefined")
      persistConnectionIndicatorHidden(hidden, localStorage);
  }

  $: peerInitial = [...peerLabel.trim()][0]?.toLocaleUpperCase() || "?";
  $: inviteLabel = callBusy ? "Sending request…" : "Invite to present";
</script>

<header class="conversation-head">
  <div class="titlebar-identity">
    {#if onpeerdetails}
      <button
        class="peer-avatar peer-details"
        style:--avatar-hue={avatarHue(peerLabel)}
        aria-label={`View status and details for ${peerLabel}`}
        title={`View status and details for ${peerLabel}`}
        onclick={onpeerdetails}
      >
        {peerInitial}
      </button>
    {:else}
      <span
        class="peer-avatar"
        style:--avatar-hue={avatarHue(peerLabel)}
        aria-hidden="true"
      >
        {peerInitial}
      </span>
    {/if}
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
            role="img"
            aria-label={peerVerified
              ? "Verified contact"
              : "Unverified contact"}
            title={peerVerified ? "Verified contact" : "Unverified contact"}
          >
            <Icon
              name={peerVerified ? "shield" : "shield-alert"}
              size={12}
            /><span class="trust-copy" aria-hidden="true">
              {peerVerified ? "Verified" : "Unverified"}
            </span>
          </span>
        {/if}
      </p>
    </div>
  </div>

  {#if connectionIndicatorHidden}
    <button
      class="connection-show"
      aria-label="Show connection speed"
      title="Show connection speed"
      onclick={() => setConnectionIndicatorHidden(false)}
    >
      <Icon name="activity" size={15} />
    </button>
  {:else}
    <ConnectionIndicator
      metrics={infrastructureMetrics}
      onhide={() => setConnectionIndicatorHidden(true)}
    />
  {/if}

  <div class="conversation-actions">
    <button
      class="toolbar-button icon-button"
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
      <Icon name="save" />
    </button>
    {#if !callLive}
      <button
        class="call-button presentation-launch icon-label"
        disabled={!peerActionsReady || callBusy}
        aria-label={inviteLabel}
        title={inviteLabel}
        onclick={onstartcall}
      >
        <Icon name="monitor" /><span class="control-label">
          {inviteLabel}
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
  </div>
</header>
