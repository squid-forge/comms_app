<script lang="ts">
  import Icon from "./Icon.svelte";
  import GroupsSection from "./GroupsSection.svelte";
  import { avatarHue, contactInitials, type Contact } from "../lib/contacts";
  import {
    ALL_CONTACTS_FILTER,
    UNLABELED_FILTER,
    contactsWithLabel,
    labelOptions,
    resolveLabelFilter,
  } from "../lib/contactManagement";
  import { focusWhenActive, handleDrawerKeydown } from "../lib/drawerKeyboard";

  export let contacts: Contact[] = [];
  export let activeRelationshipId = "";
  export let pendingContactName = "";
  export let onadd: () => void = () => {};
  export let onresumepairing: () => void = () => {};
  export let onselect: (contact: Contact) => void = () => {};
  export let onremove: (contact: Contact) => void = () => {};
  export let ondetails: (contact: Contact) => void = () => {};
  export let onstatus: () => void = () => {};
  export let onclose: () => void = () => {};
  export let drawerMode = false;
  export let groupsAvailable = false;

  let sidebar: HTMLElement;
  let labelFilter = ALL_CONTACTS_FILTER;

  $: contactLabels = labelOptions(contacts);
  $: labelFilter = resolveLabelFilter(labelFilter, contacts);
  $: visibleContacts = contactsWithLabel(contacts, labelFilter);

  function handleKeydown(event: KeyboardEvent) {
    handleDrawerKeydown(event, drawerMode, sidebar, onclose);
  }

  function lastSeen(value: string) {
    const timestamp = new Date(value);
    return Number.isFinite(timestamp.getTime())
      ? timestamp.toLocaleDateString([], {
          month: "short",
          day: "numeric",
          year:
            timestamp.getFullYear() === new Date().getFullYear()
              ? undefined
              : "numeric",
        })
      : "";
  }
</script>

<aside
  bind:this={sidebar}
  use:focusWhenActive={drawerMode}
  class="conversation-sidebar contacts-sidebar panel"
  id="contacts-sidebar"
  tabindex="-1"
  role={drawerMode ? "dialog" : undefined}
  aria-modal={drawerMode ? "true" : undefined}
  aria-label="Contacts"
  onkeydown={handleKeydown}
>
  <header class="sidebar-head">
    <h2>Contacts</h2>
    <button
      class="sidebar-close ghost"
      aria-label="Close contacts"
      title="Close contacts"
      onclick={onclose}
    >
      <Icon name="close" size={16} />
    </button>
  </header>

  <div class="contact-toolbar">
    <button class="primary icon-label" onclick={onadd}>
      <Icon name="user-plus" />Add contact
    </button>
    <button class="icon-label" onclick={onstatus}>
      <Icon name="activity" />My status
    </button>
  </div>

  {#if contactLabels.length}
    <div
      class="contact-labels"
      role="group"
      aria-label="Filter contacts by label"
    >
      <button
        type="button"
        class="contact-label-chip"
        class:active={labelFilter === ALL_CONTACTS_FILTER}
        aria-pressed={labelFilter === ALL_CONTACTS_FILTER}
        onclick={() => (labelFilter = ALL_CONTACTS_FILTER)}
      >
        All
      </button>
      {#each contactLabels as name (name)}
        <button
          type="button"
          class="contact-label-chip"
          class:active={labelFilter === name}
          aria-pressed={labelFilter === name}
          onclick={() => (labelFilter = name)}
        >
          {name}
        </button>
      {/each}
      <button
        type="button"
        class="contact-label-chip"
        class:active={labelFilter === UNLABELED_FILTER}
        aria-pressed={labelFilter === UNLABELED_FILTER}
        onclick={() => (labelFilter = UNLABELED_FILTER)}
      >
        Unlabeled
      </button>
    </div>
  {/if}

  <div class="contact-list">
    {#if groupsAvailable}
      <GroupsSection />
    {/if}
    {#if visibleContacts.length === 0 && !pendingContactName}
      <div class="sidebar-empty">
        {#if contacts.length === 0}
          <strong>No contacts yet</strong>
          <span>Exchange pairing links to start a conversation.</span>
        {:else}
          <strong>No contacts under this label</strong>
          <span>Move a contact here from its details card.</span>
        {/if}
      </div>
    {/if}

    {#if pendingContactName}
      <article class="contact-card pending-contact">
        <button
          class="contact-select"
          aria-label={`Continue pairing ${pendingContactName}`}
          title="Continue pairing"
          onclick={onresumepairing}
        >
          <span
            class="contact-avatar"
            style:--avatar-hue={avatarHue(pendingContactName)}
            aria-hidden="true"
          >
            {contactInitials(pendingContactName)}
          </span>
          <span class="contact-copy">
            <strong><bdi>{pendingContactName}</bdi></strong>
            <small>Pairing setup incomplete</small>
            <small>Continue pairing</small>
          </span>
        </button>
      </article>
    {/if}

    {#each visibleContacts as contact (contact.relationshipId)}
      {@const opened = lastSeen(contact.lastSeenAt)}
      <article
        class="contact-card with-details"
        class:active-contact={contact.relationshipId === activeRelationshipId}
      >
        <button
          class="contact-avatar contact-details"
          style:--avatar-hue={avatarHue(contact.nickname)}
          aria-label={`View status and details for ${contact.nickname}`}
          title={`View status and details for ${contact.nickname}`}
          onclick={() => ondetails(contact)}
        >
          {contactInitials(contact.nickname)}
        </button>
        <button
          class="contact-select"
          aria-current={contact.relationshipId === activeRelationshipId
            ? "true"
            : undefined}
          onclick={() => onselect(contact)}
        >
          <span class="contact-copy">
            <strong><bdi>{contact.nickname}</bdi></strong>
            <small>
              {contact.verified ? "Verified" : "Unverified"}
              {contact.relationshipId === activeRelationshipId ? " · Open" : ""}
            </small>
            {#if opened}<small>Last activity {opened}</small>{/if}
          </span>
        </button>
        {#if contact.relationshipId !== activeRelationshipId}
          <button
            class="contact-remove icon-button danger-button ghost"
            aria-label={`Remove ${contact.nickname} from contacts`}
            title="Remove contact from this device"
            onclick={() => onremove(contact)}
          >
            <Icon name="trash" size={16} />
          </button>
        {/if}
      </article>
    {/each}
  </div>
</aside>
