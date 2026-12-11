<script lang="ts">
  import type { stageStatusBadges } from "../lib/mediaFlow";
  export let badges: ReturnType<typeof stageStatusBadges>;
  export let withPreview: boolean;
</script>

{#if badges.live}
  <div
    class="call-stage-badges"
    class:with-preview={withPreview}
    aria-hidden="true"
  >
    <span class="stage-badge stage-badge-live">
      <span class="stage-badge-dot"></span>{badges.live}
    </span>
    {#each badges.sources as source (source)}
      <span class="stage-badge">{source}</span>
    {/each}
    {#if badges.quality}
      <span class="stage-badge">{badges.quality}</span>
    {/if}
    {#if badges.path}
      <span class="stage-badge stage-badge-path">{badges.path}</span>
    {/if}
  </div>
{/if}

<style>
  .call-stage-badges {
    position: absolute;
    z-index: 3;
    bottom: 10px;
    left: 10px;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    max-width: calc(100% - 20px);
    pointer-events: none;
  }

  /* Keep clear of the local share thumbnail in the opposite corner. */
  .call-stage-badges.with-preview {
    max-width: calc(100% - 220px);
  }

  .stage-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    color: #fff;
    background: rgba(5, 10, 16, 0.76);
    font-size: 0.62rem;
  }

  .stage-badge-live {
    text-transform: uppercase;
    letter-spacing: 0.06em;
    font-weight: 600;
  }

  .stage-badge-path {
    border-color: color-mix(in srgb, var(--warning) 45%, transparent);
  }

  @container stage ((max-width: 460px) or (max-height: 280px)) {
    .call-stage-badges {
      bottom: 6px;
      left: 6px;
      gap: 3px;
    }

    .call-stage-badges.with-preview {
      max-width: calc(100% - 150px);
    }

    .stage-badge {
      gap: 3px;
      padding: 2px 6px;
      font-size: 0.55rem;
    }
  }

  @container stage ((max-width: 320px) or (max-height: 200px)) {
    .call-stage-badges .stage-badge:not(.stage-badge-live) {
      display: none;
    }

    .call-stage-badges.with-preview {
      max-width: calc(100% - 110px);
    }
  }

  .stage-badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 18%, transparent);
  }
</style>
