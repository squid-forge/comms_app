<script lang="ts">
  import Icon from "./Icon.svelte";

  export let span: number;
  export let path: string;
  export let expandButton: HTMLButtonElement;
  export let onexpand: () => void;
</script>

<div class="qr-share-panel">
  <svg
    viewBox={`0 0 ${span} ${span}`}
    role="img"
    aria-label="Pairing QR code"
    shape-rendering="crispEdges"
  >
    <rect width={span} height={span} fill="#ffffff" />
    <path d={path} fill="#000000" />
  </svg>
  <div class="qr-share-footer">
    <p>Have your contact scan this code with their app.</p>
    <button
      bind:this={expandButton}
      type="button"
      class="icon-button"
      aria-label="Expand QR code"
      title="Expand QR code"
      aria-haspopup="dialog"
      onclick={onexpand}
    >
      <Icon name="maximize" />
    </button>
  </div>
</div>
