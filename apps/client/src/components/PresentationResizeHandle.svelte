<script lang="ts">
  export let handle: HTMLDivElement;
  export let beginResize: (event: PointerEvent) => void;
  export let moveResize: (event: PointerEvent) => void;
  export let endResize: (event: PointerEvent) => void;
  export let fillStage: () => void;
  export let handleResizeKeydown: (event: KeyboardEvent) => void;
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="call-stage__resize"
  bind:this={handle}
  role="separator"
  aria-label="Resize video window (arrow keys, Home fills)"
  title="Drag to resize · double-click or Home fills the window"
  tabindex="0"
  onpointerdown={beginResize}
  onpointermove={moveResize}
  onpointerup={endResize}
  onpointercancel={endResize}
  onlostpointercapture={endResize}
  ondblclick={fillStage}
  onkeydown={handleResizeKeydown}
></div>

<style>
  .call-stage__resize {
    position: absolute;
    z-index: 5;
    right: 0;
    bottom: 0;
    width: 26px;
    height: 26px;
    display: grid;
    place-items: end;
    border-end-end-radius: 12px;
    cursor: nwse-resize;
    opacity: 0.55;
    transition: opacity 140ms ease;
    touch-action: none;
    user-select: none;
  }

  .call-stage__resize::before {
    content: "";
    width: 12px;
    height: 12px;
    margin: 0 4px 4px 0;
    border-right: 2px solid rgba(255, 255, 255, 0.85);
    border-bottom: 2px solid rgba(255, 255, 255, 0.85);
    border-end-end-radius: 3px;
  }

  .call-stage__resize:hover,
  .call-stage__resize:focus-visible {
    opacity: 1;
    background: rgba(255, 255, 255, 0.12);
    outline: none;
  }

  /* The grip shrinks with the video window so it never eats the picture. */
  @container stage ((max-width: 460px) or (max-height: 280px)) {
    .call-stage__resize {
      width: 24px;
      height: 24px;
      opacity: 0.8;
    }
  }

  @container stage ((max-width: 320px) or (max-height: 200px)) {
    .call-stage__resize {
      width: 20px;
      height: 20px;
    }
  }
</style>
