<script lang="ts">
  import { customAppearance } from "../src/lib/customAppearance";
  import ConversationPage from "../src/components/ConversationPage.svelte";
  import MediaViewer from "../src/components/MediaViewer.svelte";
  import type { Contact } from "../src/lib/contacts";
  import type { MediaView, Message, Transfer } from "../src/lib/types";
  import {
    DEFAULT_APPEARANCE,
    THEME_OPTIONS,
    UI_SCALE_OPTIONS,
    type Accent,
    type ContrastMode,
    type ThemeMode,
    type UiScale,
  } from "../src/lib/appearance";

  const requestedTheme = new URLSearchParams(location.search).get("theme");
  const requestedScale = new URLSearchParams(location.search).get("scale");
  const requestedPanel = new URLSearchParams(location.search).get("panel");
  const unpaired = new URLSearchParams(location.search).get("unpaired") === "1";
  const showStream = new URLSearchParams(location.search).get("stream") === "1";
  const requestedPreview = new URLSearchParams(location.search).get("preview");
  const previewStream = {} as MediaStream;
  const mediaState: MediaView =
    showStream && requestedPreview
      ? {
          callState: "streaming",
          localStream: previewStream,
          remoteReady: requestedPreview === "both",
          screenEnabled: true,
          quality: "balanced",
        }
      : { callState: showStream ? "connected" : "idle" };
  let themeMode: ThemeMode =
    THEME_OPTIONS.find(
      (option) => option.value !== "system" && option.value === requestedTheme,
    )?.value ?? DEFAULT_APPEARANCE.theme;
  let contactsOpen = false;
  let settingsOpen = requestedPanel === "settings";
  let accent: Accent = DEFAULT_APPEARANCE.accent;
  let customBase = "";
  let customAccent = "";
  $: custom = customAppearance(themeMode, accent, customBase, customAccent);
  let contrastMode: ContrastMode = "standard";
  let uiScale: UiScale =
    UI_SCALE_OPTIONS.find((option) => option.value === requestedScale)?.value ??
    "comfortable";
  let removeFileMetadata = true;
  let identityName = "Local device";
  let viewedTransfer: Transfer | null = null;

  const contacts: Contact[] = [
    {
      relationshipId: "rel_visual_peer",
      pairingId: "pair_visual_peer",
      nickname: "River",
      verified: true,
      lastSeenAt: "2026-08-16T12:00:00Z",
    },
    {
      relationshipId: "rel_previous_peer",
      pairingId: "pair_previous_peer",
      nickname: "Previous device",
      verified: false,
      lastSeenAt: "2026-08-15T12:00:00Z",
    },
  ];
  const messages: Message[] = [
    {
      messageId: "message-incoming",
      pairingId: "pair_visual_peer",
      direction: "received",
      receivedAt: "2026-08-16T12:00:00Z",
      fromDisplayName: "River",
      payload: {
        kind: "chat",
        body: "The interface should remain readable at every supported size.",
      },
    },
    {
      messageId: "message-outgoing",
      pairingId: "pair_visual_peer",
      direction: "sent",
      receivedAt: "2026-08-16T12:01:00Z",
      fromDisplayName: "You",
      payload: {
        kind: "chat",
        body: "Navigation and recovery actions now stay explicit.",
      },
    },
    {
      messageId: "file-offer-visual",
      pairingId: "pair_visual_peer",
      direction: "received",
      receivedAt: "2026-08-16T12:02:00Z",
      fromDisplayName: "River",
      payload: {
        kind: "file_offer",
        transferId: "file-visual",
        fileName: "release-preview.png",
        mimeType: "image/png",
        caption: "Review copy",
        totalChunks: 4,
        receivedChunks: 4,
        complete: true,
        size: 2048,
      },
    },
  ];
  const transfer: Transfer = {
    transferId: "file-visual",
    fileName: "release-preview.png",
    mimeType: "image/png",
    caption: "Review copy",
    totalChunks: 4,
    receivedChunks: 4,
    complete: true,
    previewUrl:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='60'%3E%3Crect width='80' height='60' fill='%232b78d0'/%3E%3Ccircle cx='40' cy='30' r='18' fill='%23dcecff'/%3E%3C/svg%3E",
    previewAvailable: true,
    downloadUrl: "/api/files/download/file-visual",
    status: "Received",
    totalBytes: 2048,
  };
  const fileTransferPresentation = {
    byMessageId: new Map([["file-offer-visual", transfer]]),
    unlinked: [],
  };

  function closePanels() {
    contactsOpen = false;
    settingsOpen = false;
  }
</script>

<div
  class="app-shell"
  data-theme={custom.theme}
  data-custom-base={Boolean(customBase)}
  data-custom-accent={Boolean(customBase || customAccent)}
  style:--custom-bg={custom.colors["bg"]}
  style:--custom-panel={custom.colors["panel"]}
  style:--custom-raised={custom.colors["raised"]}
  style:--custom-soft={custom.colors["soft"]}
  style:--custom-workspace={custom.colors["workspace"]}
  style:--custom-surface-1={custom.colors["surface-1"]}
  style:--custom-surface-2={custom.colors["surface-2"]}
  style:--custom-surface-3={custom.colors["surface-3"]}
  style:--custom-text={custom.colors["text"]}
  style:--custom-viewer-stage={custom.colors["viewer-stage"]}
  style:--custom-media-stage={custom.colors["media-stage"]}
  style:--custom-accent={custom.colors["accent"]}
  style:--custom-on-accent={custom.colors["on-accent"]}
  data-theme-mode={themeMode}
  data-accent={accent}
  data-contrast={contrastMode}
  data-ui-scale={uiScale}
>
  <ConversationPage
    peerLabel="River"
    relationshipId="rel_visual_peer"
    pairingId={unpaired ? "" : "pair_visual_peer"}
    peerVerified={true}
    peerActionsReady={true}
    localServiceState="connected"
    contextAvailable={true}
    messagesReady={true}
    storageConfigured={true}
    callLive={showStream}
    {mediaState}
    messages={unpaired ? [] : messages}
    {fileTransferPresentation}
    {contacts}
    {contactsOpen}
    {settingsOpen}
    localStatusOk={true}
    localStatusLabel="App connected"
    bind:identityName
    peerStatus="Contact identity verified"
    storageLabel="Encrypted local profile"
    platform={{
      runtime: "browser",
      os: "linux",
      family: "desktop",
      storage: { directoryScoped: false, configured: true, label: "Browser" },
      capture: {
        screen: true,
        camera: true,
        microphone: true,
        systemAudio: true,
      },
    }}
    callStateLabel="Presentation idle"
    bind:themeMode
    bind:accent
    bind:customBase
    bind:customAccent
    bind:contrastMode
    bind:uiScale
    bind:removeFileMetadata
    ontogglecontacts={() => {
      contactsOpen = !contactsOpen;
      if (contactsOpen) settingsOpen = false;
    }}
    ontogglesettings={() => {
      settingsOpen = !settingsOpen;
      if (settingsOpen) contactsOpen = false;
    }}
    onclosepanels={closePanels}
    onview={(transfer: Transfer) => {
      viewedTransfer = transfer;
    }}
    onsend={() => Promise.resolve()}
  />
  {#if viewedTransfer}
    <MediaViewer
      transfer={viewedTransfer}
      onclose={() => (viewedTransfer = null)}
    />
  {/if}
</div>
