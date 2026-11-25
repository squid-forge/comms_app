<script lang="ts">
  import type {
    FileReceiveChoice,
    FileReceiveDecision,
  } from "../lib/fileConsent";

  export let offer: Omit<FileReceiveDecision, "choice">;
  export let disabled = false;
  export let canChooseDestination = false;
  export let onchoose: (choice: FileReceiveChoice) => void | Promise<unknown>;
  $: fitsSession = offer.commitment.size <= 8 * 1024 * 1024;
</script>

<span>
  {offer.commitment.size.toLocaleString()}
  {offer.commitment.size === 1 ? "byte" : "bytes"}
</span>
<div class="file-consent-actions">
  {#if fitsSession}
    <button {disabled} onclick={() => onchoose("sessionMemory")}>
      Open for this session
    </button>
  {/if}
  <button {disabled} onclick={() => onchoose("encryptedCache")}>
    Keep encrypted in app
  </button>
  {#if canChooseDestination}
    <button {disabled} onclick={() => onchoose("selectedDestination")}>
      Save to a file…
    </button>
  {/if}
  <button class="ghost" {disabled} onclick={() => onchoose("decline")}>
    Decline
  </button>
</div>
{#if canChooseDestination}
  <small>A saved file can be opened outside Secure Comms.</small>
{/if}
{#if !fitsSession}<small>
    Opening in memory is available for files up to 8 MiB.
  </small>{/if}
