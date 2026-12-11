<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { trapFocus } from "../lib/focusTrap";
  import Icon from "./Icon.svelte";

  export let name = "";
  export let busy = false;
  export let onsave: () => boolean | Promise<boolean> = () => false;

  let error = "";
  let nameInput: HTMLInputElement;
  let dialogPanel: HTMLElement;
  const priorFocus = document.activeElement as HTMLElement | null;

  onMount(() => void tick().then(() => nameInput?.focus()));

  function handleKeydown(event: KeyboardEvent) {
    trapFocus(event, dialogPanel);
  }

  const previousOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  onDestroy(() => {
    document.body.style.overflow = previousOverflow;
    if (priorFocus?.isConnected) priorFocus.focus();
  });

  async function save() {
    if (busy || !name.trim()) return;
    error = "";
    if (!(await onsave())) error = "Your name could not be saved. Try again.";
  }
</script>

<div class="welcome-backdrop" aria-hidden="true"></div>
<div
  bind:this={dialogPanel}
  class="welcome-dialog panel"
  role="dialog"
  tabindex="-1"
  aria-modal="true"
  aria-labelledby="welcome-title"
  aria-describedby="welcome-description"
  onkeydown={handleKeydown}
>
  <h1 id="welcome-title">Set your display name</h1>
  <p id="welcome-description">
    This is the name your contacts see. You can change it later in Settings.
  </p>
  <form
    onsubmit={(event) => {
      event.preventDefault();
      void save();
    }}
  >
    <label for="first-run-name">Your name</label>
    <input
      bind:this={nameInput}
      id="first-run-name"
      bind:value={name}
      maxlength="80"
      autocomplete="name"
      placeholder="Your display name"
      disabled={busy}
    />
    {#if error}<p class="welcome-error" role="alert">{error}</p>{/if}
    <button class="primary icon-label" disabled={busy || !name.trim()}>
      <Icon name="save" />{busy ? "Saving…" : "Continue"}
    </button>
  </form>
</div>

<style>
  .welcome-backdrop,
  .welcome-dialog {
    position: fixed;
    z-index: 80;
  }
  .welcome-backdrop {
    inset: 0;
    background: var(--drawer-backdrop);
    backdrop-filter: blur(12px) saturate(115%);
  }
  .welcome-dialog {
    top: 50%;
    left: 50%;
    width: min(430px, calc(100% - 32px));
    max-height: calc(100% - 32px);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
    padding: clamp(16px, 5vw, 36px);
    transform: translate(-50%, -50%);
    box-shadow: var(--shadow-app);
  }
  .welcome-dialog::-webkit-scrollbar {
    width: 0;
    height: 0;
    display: none;
  }
  h1,
  p {
    margin: 0;
  }
  h1 {
    font-size: clamp(1.2rem, 5vw, 1.7rem);
    letter-spacing: -0.025em;
  }
  #welcome-description {
    margin-top: clamp(6px, 2.5vw, 10px);
    color: var(--muted);
    line-height: 1.55;
  }
  form {
    display: grid;
    gap: clamp(6px, 2.5vw, 9px);
    margin-top: clamp(12px, 4.5vw, 24px);
  }
  label {
    font-size: 0.78rem;
    font-weight: 750;
  }
  input {
    min-height: 44px;
    padding: 10px 12px;
  }
  button {
    margin-top: clamp(2px, 1.5vw, 5px);
  }
  .welcome-error {
    color: var(--danger-text);
    font-size: 0.76rem;
  }
</style>
