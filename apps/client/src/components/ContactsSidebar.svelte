<script lang="ts">
  import Icon from "./Icon.svelte";
  import { contactInitials, type Contact } from "../lib/contacts";
  import { focusWhenActive, handleDrawerKeydown } from "../lib/drawerKeyboard";

  export let contacts: Contact[] = [];
  export let activeRelationshipId = "";
  export let pendingContactName = "";
  export let onadd: () => void = () => {};
  export let onresumepairing: () => void = () => {};
  export let onselect: (contact: Contact) => void = () => {};
  export let onremove: (contact: Contact) => void = () => {};
  export let onclose: () => void = () => {};
  export let drawerMode = false;

  let sidebar: HTMLElement;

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
      : "Unknown";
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

  <button class="primary sidebar-primary-action icon-label" onclick={onadd}>
    <Icon name="user-plus" />Add trusted contact
  </button>

  <div class="contact-list">
    {#if contacts.length === 0 && !pendingContactName}
      <div class="sidebar-empty">
        <strong>No contacts yet</strong>
        <span>
          Exchange pairing links to add a contact. Choose a name for them or use
          their display name.
        </span>
      </div>
    {/if}

    {#if pendingContactName}
      <article class="contact-card pending-contact">
        <button class="contact-select" onclick={onresumepairing}>
          <span class="contact-avatar" aria-hidden="true">
            {contactInitials(pendingContactName)}
          </span>
          <span class="contact-copy">
            <strong><bdi>{pendingContactName}</bdi></strong>
            <small>Pairing setup incomplete</small>
            <small>Continue to complete contact setup</small>
          </span>
        </button>
        <button
          class="contact-remove ghost"
          aria-label={`Continue pairing ${pendingContactName}`}
          title="Continue pairing"
          onclick={onresumepairing}
        >
          <Icon name="user-plus" size={15} />
        </button>
      </article>
    {/if}

    {#each contacts as contact (contact.relationshipId)}
      <article
        class="contact-card"
        class:active-contact={contact.relationshipId === activeRelationshipId}
      >
        <button
          class="contact-select"
          aria-current={contact.relationshipId === activeRelationshipId
            ? "true"
            : undefined}
          onclick={() => onselect(contact)}
        >
          <span class="contact-avatar" aria-hidden="true">
            {contactInitials(contact.nickname)}
          </span>
          <span class="contact-copy">
            <strong><bdi>{contact.nickname}</bdi></strong>
            <small>
              {contact.relationshipId === activeRelationshipId
                ? "Selected conversation"
                : "Saved contact"}
              · {contact.verified ? "verified" : "unverified"}
            </small>
            <small>Last opened {lastSeen(contact.lastSeenAt)}</small>
          </span>
        </button>
        {#if contact.relationshipId !== activeRelationshipId}
          <button
            class="contact-remove ghost"
            aria-label={`Remove ${contact.nickname} from contacts`}
            title="Remove contact from this device"
            onclick={() => onremove(contact)}
          >
            <Icon name="close" size={15} />
          </button>
        {/if}
      </article>
    {/each}
  </div>

  <p class="sidebar-footnote">
    Saved contacts can receive messages while another conversation is open.
    Verify a new contact's identity before sharing sensitive information.
  </p>
</aside>
