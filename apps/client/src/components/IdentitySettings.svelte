<script lang="ts">
  import Icon from "./Icon.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let name = "";
  export let busy = false;
  export let connected = false;
  export let onsave: () => boolean | Promise<boolean> = () => false;

  let saved = false;

  async function saveName(event: SubmitEvent) {
    event.preventDefault();
    saved = await onsave();
  }
</script>

<SettingsGroup
  title="Profile"
  description={name.trim() || "Choose the name your contacts see"}
  icon="user"
  tone="profile"
>
  <form class="sidebar-form" onsubmit={saveName}>
    <div class="field-heading">
      <label for="profile-display-name">Display name</label>
      <span role="status" aria-atomic="true">
        {busy ? "Saving…" : saved ? "Saved" : ""}
      </span>
    </div>
    <div class="inline-save">
      <input
        id="profile-display-name"
        bind:value={name}
        oninput={() => (saved = false)}
        maxlength="80"
        placeholder="Your display name"
        autocomplete="name"
        disabled={busy || !connected}
      />
      <button
        type="submit"
        class="primary icon-button"
        aria-label="Save name"
        title="Save name"
        disabled={busy || !connected || !name.trim()}
      >
        <Icon name="save" />
      </button>
    </div>
  </form>
</SettingsGroup>

<style>
  .field-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
  }

  .field-heading span {
    color: var(--muted);
    font-size: 0.75rem;
  }

  .inline-save {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 6px;
  }
</style>
