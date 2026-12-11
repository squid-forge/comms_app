<script lang="ts">
  import { callMediaSummary } from "../lib/mediaFlow";
  import type { MediaView } from "../lib/types";
  import Icon from "./Icon.svelte";

  export let mediaState: MediaView = { callState: "idle" };
  export let callLive = false;
  export let callStateLabel = "";
  export let callPanelOpen = false;
  export let pairingActive = false;
  export let pairingName = "";
  export let pairingStep: 1 | 2 = 1;
  export let pairingHandshake = "";
  export let incomingCallAction = "";
  export let ongoingCallAction = "";
  export let oncopy: (
    value: string,
    message?: string,
  ) => void | Promise<unknown> = () => {};
  export let onresumepairing: () => void = () => {};
  export let onaccept: (
    sessionId: string,
  ) => void | Promise<unknown> = () => {};
  export let onreject: (
    sessionId: string,
  ) => void | Promise<unknown> = () => {};
  export let onhangup: () => void | Promise<unknown> = () => {};
  export let ontogglecallpanel: () => void = () => {};

  $: ongoingCallDetail = callMediaSummary(mediaState);
  $: incomingCalls = mediaState.incoming ?? [];
  $: activePresentation = ["inviting", "connected", "streaming"].includes(
    mediaState.callState,
  );
</script>

{#if pairingActive || incomingCalls.length || callLive}
  <div class="conversation-notifications">
    {#if pairingActive}
      <section
        class="conversation-notification pairing-notification"
        role="status"
        aria-label={pairingStep === 2
          ? "Identity verification"
          : "Contact pairing setup"}
      >
        <span class="pairing-notification-icon" aria-hidden="true">
          <Icon name={pairingStep === 2 ? "shield" : "user-plus"} />
        </span>
        <div class="conversation-notification__copy">
          <strong>
            {pairingStep === 2
              ? `Pairing complete · verify ${pairingName || "contact"}`
              : `Finish pairing ${pairingName || "new contact"}`}
          </strong>
          <span>
            {pairingStep === 2
              ? "Pairing is complete. Verify the contact’s identity before sending."
              : "The contact name and pasted link are retained while this app stays open."}
          </span>
        </div>
        <div class="conversation-notification__actions">
          <button
            class="icon-label"
            aria-label="Copy my link"
            title="Copy my link"
            disabled={!pairingHandshake}
            onclick={() =>
              oncopy(
                pairingHandshake,
                "Pairing link copied. Clear your clipboard after sharing.",
              )}
          >
            <Icon name="copy" />Copy
          </button>
          <button
            class="primary icon-label"
            aria-label={pairingStep === 2
              ? "Verify identity"
              : "Continue pairing"}
            title={pairingStep === 2 ? "Verify identity" : "Continue pairing"}
            onclick={onresumepairing}
          >
            <Icon name="user-plus" />{pairingStep === 2 ? "Verify" : "Continue"}
          </button>
        </div>
      </section>
    {/if}

    {#if incomingCalls.length}
      {#each incomingCalls as call (call.sessionId)}
        <section
          class="conversation-notification incoming-call-notification"
          role="alert"
          aria-label={`Presentation request from ${call.callerName || "a contact"}`}
        >
          <span class="call-live-dot" aria-hidden="true"></span>
          <div class="conversation-notification__copy">
            <strong>
              Presentation request{call.callerName
                ? ` from ${call.callerName}`
                : ""}
            </strong>
            <span>
              {activePresentation
                ? "End the current presentation to answer this request."
                : "Accept to view or share screen, camera, or audio."}
            </span>
          </div>
          <div class="conversation-notification__actions">
            <button
              class="primary icon-label"
              aria-label={call.callerName
                ? `Accept${` call from ${call.callerName}`}`
                : "Accept"}
              disabled={Boolean(incomingCallAction) || activePresentation}
              onclick={() => void onaccept(call.sessionId)}
            >
              <Icon name="monitor" />{incomingCallAction === "accept"
                ? "Accepting…"
                : "Accept"}
            </button>
            <button
              class="icon-label"
              aria-label={call.callerName
                ? `Decline call from ${call.callerName}`
                : "Decline"}
              disabled={Boolean(incomingCallAction)}
              onclick={() => void onreject(call.sessionId)}
            >
              <Icon name="close" />{incomingCallAction === "reject"
                ? "Declining…"
                : "Decline"}
            </button>
          </div>
        </section>
      {/each}
    {/if}
    {#if callLive && activePresentation}
      <section
        class="conversation-notification ongoing-call-notification"
        aria-label="Active presentation"
      >
        <span class="call-live-dot" aria-hidden="true"></span>
        <div
          class="conversation-notification__copy"
          role="status"
          aria-live="polite"
        >
          <strong>{callStateLabel}</strong>
          <span>{ongoingCallDetail}</span>
        </div>
        <div class="conversation-notification__actions">
          <button
            class="icon-label"
            aria-label={callPanelOpen
              ? "Hide stream panel"
              : "Show stream panel"}
            title={callPanelOpen ? "Hide stream panel" : "Show stream panel"}
            aria-pressed={callPanelOpen}
            disabled={Boolean(ongoingCallAction)}
            onclick={ontogglecallpanel}
          >
            <Icon name="monitor" />{callPanelOpen ? "Hide" : "Show"}
          </button>
          <button
            class="danger-button icon-label"
            aria-label="End presentation"
            title="End presentation"
            disabled={Boolean(ongoingCallAction)}
            onclick={() => void onhangup()}
          >
            <Icon name="phone-off" />{ongoingCallAction === "hangup"
              ? "Ending…"
              : "End"}
          </button>
        </div>
      </section>
    {/if}
  </div>
{/if}
