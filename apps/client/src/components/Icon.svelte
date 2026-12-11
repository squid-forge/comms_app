<script lang="ts">
  export let name = "";
  export let size = 18;
</script>

<svg
  class="ui-icon"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2.2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === "user-plus"}
    <path d="M15 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="8" cy="7" r="4" />
    <path d="M19 8v6M22 11h-6" />
  {:else if name === "plus"}
    <path d="M12 5v14M5 12h14" />
  {:else if name === "settings"}
    <circle cx="12" cy="12" r="3" />
    <path
      d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.09A1.7 1.7 0 0 0 9 19.36a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.63 15 1.7 1.7 0 0 0 3.09 14H3v-4h.09A1.7 1.7 0 0 0 4.64 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.63h.01A1.7 1.7 0 0 0 10 3.09V3h4v.09A1.7 1.7 0 0 0 15 4.64a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.37 9v.01A1.7 1.7 0 0 0 20.91 10H21v4h-.09A1.7 1.7 0 0 0 19.4 15Z"
    />
  {:else if name === "sliders"}
    <path d="M4 7h5m4 0h7M4 17h9m4 0h3M9 4v6m4 4v6" />
  {:else if name === "switch-feed"}
    <path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4" />
  {:else if name === "user"}
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0 1 16 0" />
  {:else if name === "contacts"}
    <rect x="5" y="3" width="15" height="18" rx="2" />
    <path d="M3 7h4M3 12h4M3 17h4" />
    <circle cx="13" cy="10" r="2" />
    <path d="M9.5 16a3.5 3.5 0 0 1 7 0" />
  {:else if name === "activity"}
    <path d="M3 12h4l2.5-7 5 14 2.5-7h4" />
  {:else if name === "palette"}
    <path
      d="M12 3a9 9 0 0 0 0 18h1.5a2 2 0 0 0 0-4H12a2 2 0 0 1 0-4h9V12a9 9 0 0 0-9-9Z"
    />
    <circle cx="7.5" cy="10" r=".7" fill="currentColor" />
    <circle cx="9.5" cy="6.5" r=".7" fill="currentColor" />
    <circle cx="14" cy="6.5" r=".7" fill="currentColor" />
  {:else if name === "terminal"}
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="m7 9 3 3-3 3M13 15h4" />
  {:else if name === "info"}
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  {:else if name === "save"}
    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" />
    <path d="M17 21v-8H7v8M7 3v5h8" />
  {:else if name === "refresh"}
    <path d="M20 7h-5V2M4 17h5v5" />
    <path d="M5.1 9A8 8 0 0 1 18.5 5.5L20 7M4 17l1.5 1.5A8 8 0 0 0 18.9 15" />
  {:else if name === "chevron-down"}
    <path d="m6 9 6 6 6-6" />
  {:else if name === "monitor"}
    <rect x="2" y="3" width="20" height="14" rx="2" />
    <path d="M8 21h8M12 17v4" />
  {:else if name === "maximize"}
    <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
  {:else if name === "minimize"}
    <path d="M8 8H3V3M16 8h5V3M8 16H3v5M16 16h5v5" />
  {:else if name === "close"}
    <path d="M18 6 6 18M6 6l12 12" />
  {:else if name === "phone-off"}
    <path
      d="M3 16v-4a1 1 0 0 1 .4-.8 14 14 0 0 1 17.2 0 1 1 0 0 1 .4.8v4h-5v-3a9 9 0 0 0-8 0v3Z"
    />
  {:else if name === "stop"}
    <rect x="6" y="6" width="12" height="12" rx="2" />
  {:else if name === "download"}
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />
  {:else if name === "trash"}
    <path d="M3 6h18M8 6V4h8v2M19 6l-1 15H6L5 6M10 11v6M14 11v6" />
  {:else if name === "folder"}
    <path d="M3 5h6l2 2h10v12a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />
  {:else if name === "unlink"}
    <path
      d="m18 13 2-2a4 4 0 0 0-6-6l-2 2M6 11l-2 2a4 4 0 0 0 6 6l2-2M8 2v3M2 8h3M16 19v3M19 16h3"
    />
  {:else if name === "copy"}
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  {:else if name === "share"}
    <circle cx="18" cy="5" r="3" />
    <circle cx="6" cy="12" r="3" />
    <circle cx="18" cy="19" r="3" />
    <path d="m8.6 10.5 6.8-4M8.6 13.5l6.8 4" />
  {:else if name === "paste"}
    <path d="M9 5h6M9 3h6v4H9zM7 5H5v16h14V5h-2" />
  {:else if name === "shield" || name === "shield-alert"}
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
    {#if name === "shield-alert"}
      <path d="M12 8v4m0 3h.01" />
    {:else}
      <path d="m9 12 2 2 4-4" />
    {/if}
  {:else if name === "paperclip"}
    <path
      d="m21.4 11.6-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7L9.4 18a2 2 0 0 1-2.8-2.8l8.5-8.5"
    />
  {:else if name === "microphone"}
    <rect x="9" y="2" width="6" height="12" rx="3" />
    <path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8" />
  {:else if name === "send"}
    <path d="m22 2-7 20-4-9-9-4Z" />
    <path d="M22 2 11 13" />
  {:else if name === "pause"}
    <path d="M9 5v14M15 5v14" />
  {:else if name === "play"}
    <path d="m8 5 11 7-11 7Z" />
  {:else if name === "more"}
    <circle cx="5" cy="12" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="19" cy="12" r="1" />
  {:else if name === "reply"}
    <path d="m9 17-5-5 5-5M4 12h10a6 6 0 0 1 6 6v1" />
  {:else if name === "message"}
    <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />
    <path d="M8 9h8M8 13h5" />
  {:else if name === "edit"}
    <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" />
  {:else if name === "zoom-in"}
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3M11 8v6M8 11h6" />
  {:else if name === "zoom-out"}
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3M8 11h6" />
  {:else if name === "qr"}
    <rect x="3" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="3" width="7" height="7" rx="1" />
    <rect x="3" y="14" width="7" height="7" rx="1" />
    <path d="M14 14h3v3h-3zM19 19h2v2h-2zM14 19h3M19 14h2" />
  {:else if name === "camera"}
    <path
      d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"
    />
    <circle cx="12" cy="13" r="3.5" />
  {:else}
    <circle cx="12" cy="12" r="9" />
  {/if}
</svg>
