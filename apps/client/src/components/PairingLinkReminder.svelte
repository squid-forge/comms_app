<script lang="ts">
  import Icon from "./Icon.svelte";

  export let qrButton: HTMLButtonElement;
  export let qrBusy = false;
  export let oncopy: () => void | Promise<unknown>;
  export let onshowqr: () => void | Promise<void>;
</script>

<div class="setup-link-reminder">
  <div>
    <strong>Your pairing link is still available</strong>
    <span>Send it if your contact still needs to finish pairing.</span>
  </div>
  <div class="contact-link-actions">
    <button
      type="button"
      class="icon-button"
      aria-label="Copy my link"
      title="Copy my link"
      onclick={oncopy}
    >
      <Icon name="copy" />
    </button>
    <button
      bind:this={qrButton}
      type="button"
      class="icon-button"
      aria-label="Show QR"
      title="Show QR"
      aria-haspopup="dialog"
      disabled={qrBusy}
      onclick={onshowqr}
    >
      <Icon name="qr" />
    </button>
  </div>
</div>
