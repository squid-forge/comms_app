<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  export let eyebrow: string;
  export let title: string;
  export let description: string;
  export let icon = "settings";
  export let open = false;
  export let badge = "";
  export let badgeLabel = "";
  export let children: Snippet | undefined = undefined;
</script>

<details class="settings-section" {open}>
  <summary>
    <span class="settings-group-icon" aria-hidden="true">
      <Icon name={icon} size={17} />
    </span>
    <span class="settings-group-copy">
      <span class="eyebrow">{eyebrow}</span>
      <strong>{title}</strong>
      <small>{description}</small>
    </span>
    {#if badge}
      <span class="issue-badge" aria-label={badgeLabel} title={badgeLabel}
        >{badge}</span
      >
    {/if}
    <span class="settings-group-chevron" aria-hidden="true">
      <Icon name="chevron-down" size={17} />
    </span>
  </summary>
  <div class="settings-group-content">
    {#if children}{@render children()}{/if}
  </div>
</details>

<style>
  summary {
    min-height: 54px;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 10px;
    cursor: pointer;
    list-style: none;
  }

  summary::-webkit-details-marker {
    display: none;
  }

  .settings-group-icon {
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--line));
    border-radius: 12px;
    color: var(--accent);
    background: linear-gradient(
      145deg,
      color-mix(in srgb, var(--accent) 17%, var(--raised)),
      color-mix(in srgb, var(--accent) 5%, var(--soft))
    );
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 8%, transparent);
  }

  .settings-group-copy,
  .settings-group-copy > * {
    min-width: 0;
    display: block;
  }

  .settings-group-copy .eyebrow {
    margin-bottom: 2px;
    font-size: 0.62rem;
  }

  .settings-group-copy strong,
  .settings-group-copy small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .settings-group-copy strong {
    font-size: 0.84rem;
  }

  .settings-group-copy small {
    margin-top: 2px;
    color: var(--muted);
    font-size: 0.68rem;
  }

  .settings-group-chevron {
    display: grid;
    color: var(--muted);
    transition: transform 140ms ease;
  }

  details[open] .settings-group-chevron {
    transform: rotate(180deg);
  }

  .settings-group-content {
    padding-top: 14px;
    border-top: 1px solid color-mix(in srgb, var(--line) 58%, transparent);
  }

  details[open] summary {
    padding-bottom: 12px;
  }
</style>
