<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import {
    normalizeGpgFingerprint,
    type FileSaveMode,
    type FileSaveOptions,
  } from "../lib/fileSave";
  import type { Transfer } from "../lib/types";
  import Icon from "./Icon.svelte";

  export let transfer: Transfer;
  export let targetLabel = "Browser download location";
  export let initialFingerprint = "";
  export let onconfirm: (options: FileSaveOptions) => Promise<boolean>;
  export let onclose: () => void = () => {};

  let mode: FileSaveMode = "gpg";
  let fingerprint = normalizeGpgFingerprint(initialFingerprint);
  let busy = false;
  let error = "";
  let dialogPanel: HTMLElement;
  let firstControl: HTMLInputElement;
  const priorFocus = document.activeElement as HTMLElement | null;

  void tick().then(() => firstControl?.focus());

  $: normalizedFingerprint = normalizeGpgFingerprint(fingerprint);
  $: canSubmit = mode === "plaintext" || Boolean(normalizedFingerprint);

  async function submit() {
    if (busy || !canSubmit) return;
    busy = true;
    error = "";
    try {
      const saved = await onconfirm({
        mode,
        gpgFingerprint: mode === "gpg" ? normalizedFingerprint : "",
      });
      if (!saved) error = "The file was not saved. Review the error and retry.";
    } finally {
      busy = false;
    }
  }

  function close() {
    if (!busy) onclose();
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

  const previousOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  onDestroy(() => {
    document.body.style.overflow = previousOverflow;
    if (priorFocus?.isConnected) priorFocus.focus();
  });
</script>

<div
  class="contact-dialog file-save-dialog"
  role="dialog"
  tabindex="-1"
  aria-modal="true"
  aria-labelledby="save-file-title"
  onkeydown={handleKeydown}
>
  <button
    class="contact-dialog-backdrop"
    aria-label="Close save file"
    onclick={close}
  ></button>
  <section class="contact-dialog-panel panel" bind:this={dialogPanel}>
    <header class="contact-dialog-head">
      <div>
        <p class="eyebrow">File export</p>
        <h2 id="save-file-title">Save {transfer.fileName}</h2>
      </div>
      <button
        class="icon-button ghost"
        aria-label="Close"
        title="Close"
        onclick={close}><Icon name="close" /></button
      >
    </header>

    <form
      class="contact-dialog-body"
      onsubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p>
        Choose protection for this save. The destination is
        <strong>{targetLabel}</strong>.
      </p>

      <fieldset class="save-mode-grid">
        <legend>Save format</legend>
        <label class:active={mode === "gpg"}>
          <input
            bind:this={firstControl}
            bind:group={mode}
            type="radio"
            value="gpg"
          />
          <Icon name="shield" />
          <span
            ><strong>OpenPGP encrypted</strong><small>Recommended</small></span
          >
        </label>
        <label class:active={mode === "plaintext"}>
          <input bind:group={mode} type="radio" value="plaintext" />
          <Icon name="download" />
          <span><strong>Plaintext</strong><small>No app protection</small></span
          >
        </label>
      </fieldset>

      {#if mode === "gpg"}
        <label>
          <span>Full GPG/OpenPGP recipient fingerprint</span>
          <input
            bind:value={fingerprint}
            maxlength="80"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            placeholder="40- or 64-character hexadecimal fingerprint"
          />
        </label>
        <p class="save-file-guidance">
          Compare the complete fingerprint through a trusted channel. This
          one-time value is not added to Settings.
        </p>
        {#if fingerprint && !normalizedFingerprint}
          <p class="save-file-warning" role="alert">
            Enter the complete 40- or 64-character hexadecimal fingerprint, not
            an email, name, or short key ID.
          </p>
        {/if}
      {:else}
        <p class="save-file-warning">
          Plaintext leaves the app’s encrypted storage. Other apps, backups, and
          anyone with access to the destination may read it.
        </p>
      {/if}

      {#if error}<p class="save-file-warning" role="alert">{error}</p>{/if}

      <div class="contact-dialog-actions">
        <button type="button" class="ghost icon-label" onclick={close}
          ><Icon name="close" />Cancel</button
        >
        <button class="primary icon-label" disabled={busy || !canSubmit}
          ><Icon name="save" />{busy ? "Saving…" : "Save file"}</button
        >
      </div>
    </form>
  </section>
</div>
