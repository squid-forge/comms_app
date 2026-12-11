<script lang="ts">
  import type { Notice } from "../lib/types";

  export let notice: Notice = null;
</script>

<div class="minor-notice" role="status" aria-atomic="true">
  {#key notice}
    {#if notice}
      <span class={notice.level}>{notice.message}</span>
    {/if}
  {/key}
</div>

<style>
  .minor-notice {
    position: absolute;
    z-index: 30;
    inset-block-start: max(8px, env(safe-area-inset-top));
    inset-inline-end: max(8px, env(safe-area-inset-right));
    max-inline-size: min(280px, calc(100% - 24px));
    pointer-events: none;
  }

  .minor-notice span {
    display: block;
    padding: 4px 10px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface-2);
    box-shadow: var(--shadow-soft);
    color: var(--text);
    font-size: 0.75rem;
    line-height: 1.45;
    overflow-wrap: anywhere;
    animation: minor-notice-in 160ms ease-out;
  }

  .minor-notice span::before {
    content: "";
    display: inline-block;
    inline-size: 6px;
    block-size: 6px;
    margin-inline-end: 7px;
    border-radius: 50%;
    background: var(--muted);
    vertical-align: middle;
  }

  .minor-notice span.ok {
    border-color: color-mix(in srgb, var(--ok) 38%, var(--line));
  }

  .minor-notice span.ok::before {
    background: var(--ok);
  }

  .minor-notice span.error {
    border-color: color-mix(in srgb, var(--danger) 40%, var(--line));
  }

  .minor-notice span.error::before {
    background: var(--danger);
  }

  @keyframes minor-notice-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .minor-notice span {
      animation: none;
    }
  }
</style>
