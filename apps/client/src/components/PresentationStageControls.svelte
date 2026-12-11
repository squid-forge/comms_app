<script lang="ts">
  import Icon from "./Icon.svelte";

  export let floatingControls: boolean;
  export let appFullscreen: boolean;
  export let revealed: boolean;
  export let presentationMode: boolean;
  export let stageMode: boolean;
  export let presentationChatOpen: boolean;
  export let presentationToolsOpen: boolean;
  export let settingsOpen: boolean;
  export let hangupBusy: boolean;
  export let openChatButton: HTMLButtonElement | undefined;
  export let toolsToggleButton: HTMLButtonElement | undefined;
  export let ontogglefullscreen: () => void;
  export let onopenchat: () => void;
  export let ontoggletools: () => void;
  export let ontogglesettings: () => void;
  export let onhangup: () => void;
</script>

{#if floatingControls || appFullscreen}
  <div
    class="stream-stage-controls"
    class:revealed={revealed || appFullscreen}
    class:with-fullscreen-button={!floatingControls}
    role="group"
    aria-label="Presentation stage controls"
  >
    {#if floatingControls}
      <button
        class="icon-button"
        aria-label={presentationMode ? "Exit full screen" : "Enter full screen"}
        title={presentationMode ? "Exit full screen" : "Enter full screen"}
        onclick={ontogglefullscreen}
      >
        <Icon name={presentationMode ? "minimize" : "maximize"} />
      </button>
    {/if}
    {#if stageMode && !presentationChatOpen}
      <button
        bind:this={openChatButton}
        class="icon-button"
        aria-label="Open messages"
        aria-controls="stream-chat"
        aria-expanded="false"
        title="Open messages"
        onclick={onopenchat}
      >
        <Icon name="message" />
      </button>
    {/if}
    {#if stageMode}
      <button
        bind:this={toolsToggleButton}
        class="icon-button"
        aria-label="Sharing controls"
        aria-controls="presentation-sharing-controls"
        aria-expanded={presentationToolsOpen}
        title="Sharing controls"
        onclick={ontoggletools}
      >
        <Icon name="sliders" />
      </button>
      <button
        id="stage-settings-toggle"
        class="icon-button"
        aria-label={settingsOpen ? "Close settings" : "Open settings"}
        aria-controls="settings-sidebar"
        aria-expanded={settingsOpen}
        title={settingsOpen ? "Close settings" : "Open settings"}
        onclick={ontogglesettings}
      >
        <Icon name="settings" />
      </button>
      <button
        class="icon-button stage-end-presentation"
        aria-label="End presentation"
        title="End presentation"
        disabled={hangupBusy}
        onclick={onhangup}
      >
        <Icon name="phone-off" />
      </button>
    {/if}
  </div>
{/if}
