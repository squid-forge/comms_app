<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { trapFocus } from "../lib/focusTrap";
  import Icon from "./Icon.svelte";

  export let initialStep: 1 | 2 = 1;
  export let handshake = "";
  export let verificationCode = "";
  export let contactName = "";
  export let peerLink = "";
  export let onpair: (link: string) => Promise<boolean>;
  export let onverify: () => Promise<boolean>;
  export let onfinish: () => void = () => {};
  export let onclose: () => void = () => {};
  export let ondiscard: () => void = () => {};
  export let oncopy: (
    value: string,
    message?: string,
  ) => void | Promise<unknown> = () => {};

  let step: 1 | 2 = initialStep;
  let error = "";
  let busy = false;
  const shareAvailable =
    typeof navigator !== "undefined" && typeof navigator.share === "function";
  let dialogPanel: HTMLElement;
  let firstInput: HTMLInputElement;
  let skipButton: HTMLButtonElement;
  const priorFocus = document.activeElement as HTMLElement | null;

  focusCurrentStep();

  function focusCurrentStep() {
    void tick().then(() => (step === 2 ? skipButton : firstInput)?.focus());
  }

  function close() {
    if (!busy) onclose();
  }

  async function pasteLink() {
    error = "";
    try {
      if (!navigator.clipboard?.readText)
        throw new Error("Clipboard access is unavailable.");
      peerLink = (await navigator.clipboard.readText()).trim();
      if (!peerLink) error = "No pairing link was found on the clipboard.";
    } catch {
      error =
        "Clipboard access is unavailable. Paste the pairing link manually.";
    }
  }

  async function shareLink() {
    if (!handshake || !shareAvailable) return;
    error = "";
    try {
      await navigator.share({
        title: "Secure Comms contact link",
        text: handshake,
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
    if (busy || !contactName.trim() || !peerLink.trim()) return;
    if (peerLink.trim() === handshake) {
      error =
        "This pairing link belongs to your app. Use the link from your contact's app.";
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
    trapFocus(event, dialogPanel);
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
        onclick={close}
      >
        <Icon name="close" />
      </button>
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
          Exchange pairing links with your contact. Each link can be used once.
          After pairing, the app creates a new link for your next contact.
        </p>
        <label>
          <span>Contact name</span>
          <input
            bind:this={firstInput}
            bind:value={contactName}
            type="text"
            autocomplete="off"
            maxlength="80"
            placeholder="For example, Casey"
            disabled={busy}
            required
          />
        </label>
        <div class="link-box contact-link-box">
          <code>
            {handshake
              ? "Your pairing link is ready · hidden"
              : "Generating link…"}
          </code>
          <button
            type="button"
            class="icon-label"
            disabled={!handshake}
            onclick={() =>
              oncopy(
                handshake,
                "Pairing link copied. Clear your clipboard after sharing.",
              )}
          >
            <Icon name="copy" />Copy link
          </button>
          {#if shareAvailable}
            <button
              type="button"
              class="icon-label"
              disabled={!handshake}
              onclick={shareLink}
            >
              <Icon name="share" />Share link
            </button>
          {/if}
        </div>
        <label>
          <span>Contact’s pairing link</span>
          <input
            bind:value={peerLink}
            type="password"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="Paste your contact’s pairing link"
            disabled={busy}
          />
        </label>
        <div class="contact-dialog-actions">
          <button
            type="button"
            class="ghost icon-label"
            disabled={busy}
            onclick={ondiscard}
          >
            <Icon name="trash" />Discard setup
          </button>
          <button type="button" class="ghost icon-label" onclick={close}>
            <Icon name="close" />Finish later
          </button>
          <button
            type="button"
            class="icon-label"
            disabled={busy}
            onclick={pasteLink}
          >
            <Icon name="paste" />Paste
          </button>
          <button
            class="primary icon-label"
            disabled={busy || !contactName.trim() || !peerLink.trim()}
          >
            <Icon name="user-plus" />{busy ? "Pairing…" : "Pair contact"}
          </button>
        </div>
      </form>
    {:else}
      <div class="contact-dialog-body">
        <p>
          Compare the full code, including uppercase and lowercase letters,
          through a separate trusted channel. Messaging stays locked until you
          verify the contact.
        </p>
        {#if contactName && contactName !== "Not paired"}
          <p class="contact-name-summary">
            Saved as <strong><bdi>{contactName}</bdi></strong>
          </p>
        {/if}
        <div class="setup-link-reminder">
          <div>
            <strong>Your pairing link is still available</strong>
            <span>
              Copy and send it now if you have not already. After this pairing,
              the app has replaced it with a new one for the next contact.
            </span>
          </div>
          <button
            type="button"
            class="icon-label"
            disabled={!handshake}
            onclick={() =>
              oncopy(
                handshake,
                "Pairing link copied. Clear your clipboard after sharing.",
              )}
          >
            <Icon name="copy" />Copy my link
          </button>
        </div>
        <div class="verification-code">
          <span>Identity verification code</span>
          <code>{verificationCode || "Unavailable"}</code>
          <button
            class="icon-label"
            disabled={!verificationCode}
            onclick={() => oncopy(verificationCode, "Verification code copied")}
          >
            <Icon name="copy" />Copy code
          </button>
        </div>
        <div class="contact-dialog-actions">
          <button
            bind:this={skipButton}
            class="ghost icon-label"
            disabled={busy}
            onclick={onfinish}
          >
            <Icon name="close" />{initialStep === 2 ? "Close" : "Skip for now"}
          </button>
          <button
            class="primary icon-label"
            disabled={busy || !verificationCode}
            onclick={verify}
          >
            <Icon name="shield" />{busy ? "Saving…" : "Verify matching codes"}
          </button>
        </div>
      </div>
    {/if}

    {#if error}<p class="contact-dialog-error" role="alert">{error}</p>{/if}
  </section>
</div>
