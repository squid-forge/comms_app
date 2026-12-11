<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  export let title: string;
  export let description = "";
  export let icon = "settings";
  export let tone:
    | "accent"
    | "profile"
    | "session"
    | "runtime"
    | "infrastructure"
    | "appearance"
    | "privacy"
    | "diagnostics"
    | "about" = "accent";
  export let open = false;
  export let onopenchange: ((open: boolean) => void) | undefined = undefined;
  export let badge = "";
  export let badgeLabel = "";
  export let children: Snippet | undefined = undefined;
</script>

<details
  class={`settings-section settings-tone-${tone}`}
  bind:open
  ontoggle={(event) => onopenchange?.(event.currentTarget.open)}
>
  <summary class:has-badge={Boolean(badge)}>
    <span class="settings-group-icon" aria-hidden="true">
      <Icon name={icon} size={17} />
    </span>
    <span class="settings-group-copy">
      <strong>{title}</strong>
      {#if description}<small>{description}</small>{/if}
    </span>
    {#if badge}
      <span class="issue-badge" aria-label={badgeLabel} title={badgeLabel}>
        {badge}
      </span>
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
  details {
    --settings-tone: var(--accent);
  }

  summary {
    min-height: 44px;
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr) 16px;
    align-items: center;
    gap: 8px;
    padding: 4px 6px;
    border-radius: var(--radius-lg);
    cursor: pointer;
    list-style: none;
  }

  summary.has-badge {
    grid-template-columns: 28px minmax(0, 1fr) auto 16px;
  }

  summary::-webkit-details-marker {
    display: none;
  }

  summary:hover {
    background: var(--surface-hover);
  }

  details[open] summary {
    background: color-mix(in srgb, var(--settings-tone) 7%, transparent);
  }

  .settings-group-icon {
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 8px;
    color: color-mix(in srgb, var(--settings-tone) 88%, var(--text));
    background: color-mix(in srgb, var(--settings-tone) 16%, var(--panel));
    box-shadow: inset 0 0 0 1px
      color-mix(in srgb, var(--settings-tone) 28%, transparent);
    transition:
      color 140ms ease,
      background-color 140ms ease,
      box-shadow 140ms ease;
  }

  details[open] .settings-group-icon {
    color: color-mix(in srgb, var(--settings-tone) 92%, var(--text));
    background: color-mix(in srgb, var(--settings-tone) 24%, var(--panel));
    box-shadow: inset 0 0 0 1px
      color-mix(in srgb, var(--settings-tone) 42%, transparent);
  }

  .settings-tone-profile {
    --settings-tone: var(--settings-profile);
  }

  .settings-tone-session {
    --settings-tone: var(--settings-session);
  }

  .settings-tone-runtime {
    --settings-tone: var(--settings-runtime);
  }

  .settings-tone-infrastructure {
    --settings-tone: var(--settings-infrastructure);
  }

  .settings-tone-appearance {
    --settings-tone: var(--settings-appearance);
  }

  .settings-tone-privacy {
    --settings-tone: var(--settings-privacy);
  }

  .settings-tone-diagnostics {
    --settings-tone: var(--settings-diagnostics);
  }

  .settings-tone-about {
    --settings-tone: var(--settings-about);
  }

  .settings-group-copy,
  .settings-group-copy > * {
    min-width: 0;
    display: block;
  }

  .settings-group-copy strong,
  .settings-group-copy small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .settings-group-copy strong {
    color: color-mix(in srgb, var(--settings-tone) 78%, var(--text));
    font-size: 0.85rem;
    font-weight: 720;
    letter-spacing: -0.005em;
    line-height: 1.25;
    transition: color 140ms ease;
  }

  .settings-group-copy small {
    margin-top: 1px;
    color: var(--muted);
    font-size: 0.67rem;
    line-height: 1.3;
    opacity: 0.9;
  }

  .settings-group-chevron {
    display: grid;
    color: var(--muted);
    transition:
      color 140ms ease,
      transform 140ms ease;
  }

  details[open] .settings-group-chevron {
    color: var(--settings-tone);
    transform: rotate(180deg);
  }

  .settings-group-content {
    padding: 6px 4px 8px;
    border-top: 1px solid var(--line-subtle);
    margin-top: 2px;
  }
</style>
