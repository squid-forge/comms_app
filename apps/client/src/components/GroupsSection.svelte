<script lang="ts">
  import { tick } from "svelte";
  import { api, type GroupSummary } from "../lib/api";
  import Icon from "./Icon.svelte";

  let groups: GroupSummary[] = [];
  let loaded = false;
  let loading = false;
  let loadFailed = false;
  let editing = false;
  let saving = false;
  let name = "";
  let error = "";
  let announcement = "";
  let nameInput: HTMLInputElement;
  let addButton: HTMLButtonElement;

  async function loadGroups() {
    if (loaded || loading) return;
    loading = true;
    loadFailed = false;
    try {
      groups = await api.groups();
      loaded = true;
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  }

  async function openForm() {
    announcement = "";
    editing = true;
    await tick();
    nameInput?.focus();
  }

  async function closeForm() {
    editing = false;
    error = "";
    name = "";
    await tick();
    addButton?.focus();
  }

  async function saveGroup(event: SubmitEvent) {
    event.preventDefault();
    if (saving || !name.trim()) return;
    saving = true;
    error = "";
    try {
      const group = await api.createGroup(name.trim());
      if (!groups.some((item) => item.groupId === group.groupId))
        groups = [...groups, group];
      announcement = `Group saved: ${group.name}`;
      await closeForm();
    } catch {
      error = "Could not save the group. Try again.";
    } finally {
      saving = false;
    }
  }
</script>

<details
  class="shared-groups"
  ontoggle={(event) => {
    if (event.currentTarget.open) void loadGroups();
  }}
>
  <summary>Groups</summary>
  <div class="group-content">
    <p>Group chat and invitations are in development.</p>
    {#if editing}
      <form onsubmit={saveGroup}>
        <label>
          Group name
          <input
            bind:this={nameInput}
            bind:value={name}
            maxlength="80"
            autocomplete="off"
            required
            readonly={saving}
          />
        </label>
        <div class="group-form-actions">
          <button type="button" disabled={saving} onclick={closeForm}>
            Cancel
          </button>
          <button
            type="submit"
            class="primary"
            disabled={saving || !name.trim()}
          >
            {saving ? "Creating…" : "Create group"}
          </button>
        </div>
        {#if error}<p class="group-error" role="alert">{error}</p>{/if}
      </form>
    {:else}
      <button
        bind:this={addButton}
        type="button"
        class="icon-label"
        disabled={!loaded}
        onclick={openForm}
      >
        <Icon name="plus" />Add group
      </button>
    {/if}
    <span class="visually-hidden" role="status">{announcement}</span>
    {#if loading}
      <p role="status">Loading groups…</p>
    {:else if loadFailed}
      <p role="status">Could not load groups.</p>
      <button type="button" onclick={loadGroups}>Retry</button>
    {:else if loaded && groups.length === 0}
      <p>No groups yet.</p>
    {:else if groups.length > 0}
      <ul aria-label="Shared groups">
        {#each groups as group (group.groupId)}
          <li>
            <strong><bdi>{group.name}</bdi></strong>
            {#if group.channels.length}
              <small>{group.channels.join(", ")}</small>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</details>

<style>
  .shared-groups {
    min-width: 0;
    border: 1px solid var(--line-subtle);
    border-radius: var(--radius-lg);
    background: var(--soft);
  }

  summary {
    min-height: 44px;
    padding: 10px;
    cursor: pointer;
    font-weight: 650;
  }

  .group-content,
  form,
  label,
  ul {
    display: grid;
    gap: 6px;
  }

  .group-content {
    padding: 2px 10px 10px;
  }

  input,
  button {
    min-height: 44px;
  }

  input {
    padding-inline: 8px;
  }

  .group-form-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }

  .group-form-actions button {
    padding-inline: 5px;
  }

  ul,
  p {
    margin: 0;
  }

  ul {
    padding: 0;
    list-style: none;
  }

  li {
    padding: 6px 2px;
    border-top: 1px solid var(--line-subtle);
    overflow-wrap: anywhere;
  }

  li small,
  p {
    display: block;
    color: var(--muted);
  }

  p.group-error {
    color: var(--danger-text);
  }
</style>
