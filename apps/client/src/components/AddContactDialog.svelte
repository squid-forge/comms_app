<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { retainSetupPairingLink } from "../lib/pairingScope.js";
  import Icon from "./Icon.svelte";

  export let initialStep: 1 | 2 = 1;
  export let handshake = "";
  export let verificationCode = "";
  export let contactName = "";
  export let onpair: (link: string) => Promise<boolean>;
  export let onverify: () => Promise<boolean>;
  export let onfinish: () => void = () => {};
  export let onclose: () => void = () => {};
  export let oncopy: (
    value: string,
    message?: string,
  ) => void | Promise<unknown> = () => {};

  let step: 1 | 2 = initialStep;
  let peerLink = "";
  let error = "";
  let busy = false;
  let setupHandshake = "";
  const shareAvailable =
    typeof navigator !== "undefined" && typeof navigator.share === "function";
  let dialogPanel: HTMLElement;
  let firstInput: HTMLInputElement;
  let skipButton: HTMLButtonElement;
  const priorFocus = document.activeElement as HTMLElement | null;

  $: rememberSetupHandshake(handshake);
  $: savedContactName = contactName;

  focusCurrentStep();

  function focusCurrentStep() {
    void tick().then(() => (step === 2 ? skipButton : firstInput)?.focus());
  }

  function close() {
    if (!busy) onclose();
  }

  function rememberSetupHandshake(availableLink: string) {
    setupHandshake = retainSetupPairingLink(setupHandshake, availableLink);
  }

  async function pasteLink() {
    error = "";
    try {
      if (!navigator.clipboard?.readText)
        throw new Error("Clipboard API unavailable");
      peerLink = (await navigator.clipboard.readText()).trim();
      if (!peerLink) error = "The clipboard does not contain a pairing link.";
    } catch {
      error = "Clipboard access is unavailable. Paste the link into the field.";
    }
  }

  async function shareLink() {
    if (!setupHandshake || !shareAvailable) return;
    error = "";
    try {
      await navigator.share({
        title: "Comms App contact link",
        text: setupHandshake,
      });
    } catch (shareError) {
      if (
        shareError instanceof DOMException &&
        shareError.name === "AbortError"
      )
        return;
      error = "The system share menu is unavailable. Copy the link instead.";
    }
  }

  async function pair() {
    if (busy || !peerLink.trim()) return;
    if (peerLink.trim() === setupHandshake) {
      error =
        "That is this app’s own pairing link. Paste the link from the other app.";
      return;
    }
    busy = true;
    error = "";
    try {
      if (await onpair(peerLink.trim())) {
        peerLink = "";
        step = 2;
        focusCurrentStep();
      } else {
        error =
          "The contact could not be paired. Check the link and try again.";
      }
    } finally {
      busy = false;
    }
  }

  async function verify() {
    if (busy) return;
    busy = true;
    error = "";
    try {
      if (await onverify()) onfinish();
      else
        error = "Verification could not be saved. Try again or skip for now.";
    } finally {
      busy = false;
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab" || !dialogPanel) return;
    const focusable = [
      ...dialogPanel.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ),
    ];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function blockBodyScroll() {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }

  const restoreBodyScroll = blockBodyScroll();
  onDestroy(() => {
    restoreBodyScroll();
    if (priorFocus?.isConnected) priorFocus.focus();
  });
</script>

<div
  class="contact-dialog"
  role="dialog"
  tabindex="-1"
  aria-modal="true"
  aria-labelledby="add-contact-title"
  onkeydown={handleKeydown}
>
  <button
    class="contact-dialog-backdrop"
    aria-label="Close add contact"
    onclick={close}
  ></button>
  <section class="contact-dialog-panel panel" bind:this={dialogPanel}>
    <header class="contact-dialog-head">
      <div>
        <p class="eyebrow">
          {initialStep === 2 ? "Contact security" : `Step ${step} of 2`}
        </p>
        <h2 id="add-contact-title">
          {step === 1 ? "Exchange secure links" : "Compare identities"}
        </h2>
      </div>
      <button
        class="icon-button ghost"
        aria-label="Close"
        title="Close"
        onclick={close}><Icon name="close" /></button
      >
    </header>

    {#if step === 1}
      <form
        class="contact-dialog-body"
        onsubmit={(event) => {
          event.preventDefault();
          void pair();
        }}
      >
        <p>
          Each app must copy its current hidden link and paste the other app’s
          link. A successful pairing consumes this link and the app immediately
          creates a different one for the next contact.
        </p>
        <div class="link-box contact-link-box">
          <code
            >{setupHandshake
              ? "Your secret link is ready · hidden"
              : "Generating link…"}</code
          >
          <button
            type="button"
            class="icon-label"
            disabled={!setupHandshake}
            onclick={() =>
              oncopy(
                setupHandshake,
                "Pairing link copied; clear your clipboard after sharing",
              )}><Icon name="copy" />Copy link</button
          >
          {#if shareAvailable}
            <button
              type="button"
              class="icon-label"
              disabled={!setupHandshake}
              onclick={shareLink}><Icon name="share" />Share link</button
            >
          {/if}
        </div>
        <label>
          <span>Contact’s secret pairing link</span>
          <input
            bind:this={firstInput}
            bind:value={peerLink}
            type="password"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="Paste the secret link"
            disabled={busy}
          />
        </label>
        <div class="contact-dialog-actions">
          <button type="button" class="ghost icon-label" onclick={close}
            ><Icon name="close" />Cancel</button
          >
          <button
            type="button"
            class="icon-label"
            disabled={busy}
            onclick={pasteLink}><Icon name="paste" />Paste</button
          >
          <button class="primary icon-label" disabled={busy || !peerLink.trim()}
            ><Icon name="user-plus" />{busy
              ? "Pairing…"
              : "Pair contact"}</button
          >
        </div>
      </form>
    {:else}
      <div class="contact-dialog-body">
        <p>
          Compare this case-sensitive code over a separate trusted channel.
          Skipping keeps messaging locked until you verify from Contacts.
        </p>
        {#if savedContactName && savedContactName !== "Not paired"}
          <p class="contact-name-summary">
            Saved as <strong><bdi>{savedContactName}</bdi></strong>
          </p>
        {/if}
        <div class="setup-link-reminder">
          <div>
            <strong>Your sharing link is still available</strong>
            <span>
              Copy and send it now if you have not already. After this pairing,
              the app has replaced it with a new one for the next contact.
            </span>
          </div>
          <button
            type="button"
            class="icon-label"
            disabled={!setupHandshake}
            onclick={() =>
              oncopy(
                setupHandshake,
                "Pairing link copied; clear your clipboard after sharing",
              )}><Icon name="copy" />Copy my link</button
          >
        </div>
        <div class="verification-code">
          <span>Identity match code</span>
          <code>{verificationCode || "Unavailable"}</code>
          <button
            class="icon-label"
            disabled={!verificationCode}
            onclick={() => oncopy(verificationCode, "Verification code copied")}
            ><Icon name="copy" />Copy code</button
          >
        </div>
        <div class="contact-dialog-actions">
          <button
            bind:this={skipButton}
            class="ghost icon-label"
            disabled={busy}
            onclick={onfinish}
            ><Icon name="close" />{initialStep === 2
              ? "Close"
              : "Skip for now"}</button
          >
          <button
            class="primary icon-label"
            disabled={busy || !verificationCode}
            onclick={verify}
            ><Icon name="shield" />{busy
              ? "Saving…"
              : "Codes match — verify"}</button
          >
        </div>
      </div>
    {/if}

    {#if error}<p class="contact-dialog-error" role="alert">{error}</p>{/if}
  </section>
</div>
