<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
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
    if (event.key !== "Tab" || !dialogPanel) return;
    const focusable = [
      ...dialogPanel.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled])",
      ),
    ];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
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
  <span class="welcome-mark" aria-hidden="true">SC</span>
  <p class="eyebrow">Welcome</p>
  <h1 id="welcome-title">Choose your name</h1>
  <p id="welcome-description">
    Set the single name people will see in invitations, conversations, and
    calls. You can change it later in Settings.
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
      placeholder="Enter the name others will see"
      disabled={busy}
    />
    {#if error}<p class="welcome-error" role="alert">{error}</p>{/if}
    <button class="primary icon-label" disabled={busy || !name.trim()}>
      <Icon name="save" />{busy ? "Saving…" : "Continue"}
    </button>
  </form>
  <small>Your name stays in your encrypted local profile.</small>
</div>

<style>
  .welcome-backdrop,
  .welcome-dialog {
    position: fixed;
    z-index: 80;
  }
  .welcome-backdrop {
    inset: 0;
    background: color-mix(in srgb, var(--bg) 84%, transparent);
    backdrop-filter: blur(10px);
  }
  .welcome-dialog {
    top: 50%;
    left: 50%;
    width: min(430px, calc(100% - 32px));
    padding: clamp(24px, 5vw, 36px);
    transform: translate(-50%, -50%);
    box-shadow: var(--shadow-app);
  }
  .welcome-mark {
    width: 52px;
    height: 52px;
    display: grid;
    place-items: center;
    margin-bottom: 20px;
    border-radius: 15px;
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 900;
  }
  h1,
  p {
    margin: 0;
  }
  h1 {
    font-size: clamp(1.55rem, 5vw, 2rem);
  }
  #welcome-description {
    margin-top: 10px;
    color: var(--muted);
    line-height: 1.55;
  }
  form {
    display: grid;
    gap: 9px;
    margin-top: 24px;
  }
  label {
    font-size: 0.78rem;
    font-weight: 750;
  }
  input {
    min-height: 46px;
    padding: 10px 12px;
  }
  button {
    margin-top: 5px;
  }
  small {
    display: block;
    margin-top: 16px;
    color: var(--muted);
    line-height: 1.4;
  }
  .welcome-error {
    color: var(--danger-text);
    font-size: 0.76rem;
  }
</style>
