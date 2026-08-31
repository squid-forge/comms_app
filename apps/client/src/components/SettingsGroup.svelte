<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  export let eyebrow: string;
  export let title: string;
  export let description: string;
  export let icon = "settings";
  export let tone:
    | "accent"
    | "profile"
    | "runtime"
    | "infrastructure"
    | "appearance"
    | "privacy"
    | "diagnostics"
    | "about" = "accent";
  export let open = false;
  export let badge = "";
  export let badgeLabel = "";
  export let children: Snippet | undefined = undefined;
</script>

<details class={`settings-section settings-tone-${tone}`} {open}>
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
  details {
    --settings-tone: var(--accent);
  }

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
    border: 0;
    border-radius: 12px;
    color: var(--settings-tone);
    background: linear-gradient(
      145deg,
      color-mix(in srgb, var(--settings-tone) 22%, var(--raised)),
      color-mix(in srgb, var(--settings-tone) 8%, var(--soft))
    );
    box-shadow:
      0 8px 18px color-mix(in srgb, var(--settings-tone) 13%, transparent),
      inset 0 1px 0 color-mix(in srgb, white 9%, transparent);
  }

  .settings-tone-profile {
    --settings-tone: var(--settings-profile);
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

  .settings-group-copy .eyebrow {
    margin-bottom: 2px;
    color: var(--settings-tone);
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
    transition:
      color 140ms ease,
      transform 140ms ease;
  }

  details[open] .settings-group-chevron {
    color: var(--settings-tone);
    transform: rotate(180deg);
  }

  .settings-group-content {
    padding-top: 14px;
    border-top: 1px solid
      color-mix(in srgb, var(--settings-tone) 20%, var(--line));
  }

  details[open] summary {
    padding-bottom: 12px;
  }
</style>
