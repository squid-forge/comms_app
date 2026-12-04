<script lang="ts">
  import type { FileReceiveChoice } from "../lib/fileConsent";
  import Icon from "./Icon.svelte";

  export let canOpenInSession = false;
  export let disabled = false;
  export let canChooseDestination = false;
  export let onchoose: (choice: FileReceiveChoice) => void | Promise<unknown>;
</script>

{#if canOpenInSession}
  <button
    class="message-action icon-label"
    {disabled}
    onclick={() => onchoose("sessionMemory")}
  >
    <Icon name="play" />Open for this session
  </button>
{/if}
<button
  class="message-action icon-label"
  {disabled}
  onclick={() => onchoose("encryptedCache")}
>
  <Icon name="shield" />Keep encrypted in app
</button>
{#if canChooseDestination}
  <button
    class="message-action icon-label"
    {disabled}
    onclick={() => onchoose("selectedDestination")}
  >
    <Icon name="download" />Save to a file…
  </button>
{/if}
<button
  class="message-action icon-label"
  {disabled}
  onclick={() => onchoose("decline")}
>
  <Icon name="close" />Decline
</button>
