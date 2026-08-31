<script lang="ts">
  import Icon from "./Icon.svelte";
  import SettingsGroup from "./SettingsGroup.svelte";

  export let name = "";
  export let busy = false;
  export let connected = false;
  export let onsave: () => boolean | Promise<boolean> = () => false;
</script>

<SettingsGroup
  eyebrow="Profile"
  title="Your identity"
  description={name.trim() || "Set the name contacts see"}
  icon="user"
  tone="profile"
  open
>
  <form
    class="sidebar-form"
    onsubmit={(event) => {
      event.preventDefault();
      void onsave();
    }}
  >
    <label>
      <span>Display name</span>
      <input
        bind:value={name}
        maxlength="80"
        placeholder="Enter the name others will see"
        autocomplete="name"
        disabled={busy || !connected}
      />
    </label>
    <button
      class="primary icon-label"
      disabled={busy || !connected || !name.trim()}
    >
      <Icon name="save" />{busy ? "Saving…" : "Save name"}
    </button>
  </form>
</SettingsGroup>
