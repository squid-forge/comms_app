<script lang="ts">
  import { onMount, tick, type Snippet } from "svelte";
  import type { Message, Transfer } from "../lib/types";
  import Icon from "./Icon.svelte";
  import {
    createConversationScrollSnapshot,
    isNearConversationBottom,
    newReceivedMessageCount,
    restoredConversationScrollTop,
    shouldFollowConversationTail,
    type ConversationScrollSnapshot,
  } from "../lib/conversationScroll";
  export let pairingId: string;
  export let messagesReady: boolean;
  export let messages: Message[];
  export let unlinked: Transfer[];
  export let children: Snippet;
  let messagesElement: HTMLElement;
  let activeScrollScope = "";
  const scrollPositions = new Map<string, ConversationScrollSnapshot>();
  let storedScroll: ConversationScrollSnapshot | null = null;
  let scrollRestorePending = false;
  let renderedMessageIds = new Set<string>();
  let scrollRenderSequence = 0;
  let atLatestMessage = true;
  let showJumpToLatest = false;
  let newMessagesBelow = 0;
  $: synchronizeConversationScroll(
    pairingId,
    messagesReady,
    messages,
    unlinked,
  );
  function scrollMetrics() {
    return {
      scrollTop: messagesElement?.scrollTop || 0,
      scrollHeight: messagesElement?.scrollHeight || 0,
      clientHeight: messagesElement?.clientHeight || 0,
    };
  }
  function refreshScrollControls() {
    if (!messagesElement) return;
    atLatestMessage = isNearConversationBottom(scrollMetrics());
    showJumpToLatest =
      (messages.length > 0 || unlinked.length > 0) && !atLatestMessage;
    if (atLatestMessage) newMessagesBelow = 0;
  }
  function setScrollTop(top: number, smooth = false) {
    if (!messagesElement) return;
    const boundedTop = Math.max(
      0,
      Math.min(
        top,
        messagesElement.scrollHeight - messagesElement.clientHeight,
      ),
    );
    if (smooth && typeof messagesElement.scrollTo === "function") {
      messagesElement.scrollTo({ top: boundedTop, behavior: "smooth" });
    } else {
      messagesElement.scrollTop = boundedTop;
    }
    handleMessagesScroll();
  }
  function jumpToLatest() {
    newMessagesBelow = 0;
    setScrollTop(messagesElement?.scrollHeight || 0, true);
  }
  function handleMessagesScroll() {
    refreshScrollControls();
  }

  function activateScrollScope(scope: string) {
    if (scope === activeScrollScope) return false;
    if (activeScrollScope && messagesElement && !scrollRestorePending) {
      scrollPositions.delete(activeScrollScope);
      scrollPositions.set(
        activeScrollScope,
        createConversationScrollSnapshot(scrollMetrics()),
      );
      if (scrollPositions.size > 64) {
        const oldest = scrollPositions.keys().next().value;
        if (oldest !== undefined) scrollPositions.delete(oldest);
      }
    }
    activeScrollScope = scope;
    storedScroll = scrollPositions.get(scope) ?? null;
    scrollRestorePending = Boolean(scope);
    renderedMessageIds = new Set();
    newMessagesBelow = 0;
    showJumpToLatest = false;
    atLatestMessage = true;
    return true;
  }

  function synchronizeConversationScroll(
    scope: string,
    available: boolean,
    nextMessages: Message[],
    nextTransfers: Transfer[],
  ) {
    const scopeChanged = activateScrollScope(scope);
    const wasNearBottom =
      scopeChanged ||
      !messagesElement ||
      isNearConversationBottom(scrollMetrics());
    const addedMessages = scopeChanged
      ? []
      : nextMessages.filter(
          (message) => !renderedMessageIds.has(message.messageId),
        );
    renderedMessageIds = new Set(
      nextMessages.map((message) => message.messageId),
    );
    const hasItems = nextMessages.length > 0 || nextTransfers.length > 0;
    const sequence = ++scrollRenderSequence;

    void tick().then(() => {
      if (sequence !== scrollRenderSequence || scope !== activeScrollScope)
        return;
      if (!messagesElement) return;

      if (scrollRestorePending) {
        if (!available || !hasItems) {
          refreshScrollControls();
          return;
        }
        scrollRestorePending = false;
        const top = storedScroll
          ? restoredConversationScrollTop(scrollMetrics(), storedScroll)
          : messagesElement.scrollHeight;
        storedScroll = null;
        setScrollTop(top);
        return;
      }

      if (!hasItems) {
        newMessagesBelow = 0;
        setScrollTop(0);
        return;
      }

      if (
        addedMessages.length > 0 &&
        shouldFollowConversationTail(wasNearBottom, addedMessages)
      ) {
        setScrollTop(messagesElement.scrollHeight);
        return;
      }

      newMessagesBelow = Math.min(
        99,
        newMessagesBelow + newReceivedMessageCount(addedMessages),
      );
      refreshScrollControls();
    });
  }

  onMount(() => {
    try {
      localStorage.removeItem("secure-comms-conversation-scroll-v1");
    } catch {
      // The browser can disable local storage.
    }
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (scrollRestorePending) return;
            if (atLatestMessage && messagesElement)
              setScrollTop(messagesElement.scrollHeight);
            else refreshScrollControls();
          });
    if (messagesElement) resizeObserver?.observe(messagesElement);
    return () => resizeObserver?.disconnect();
  });
</script>

<section class="timeline">
  <h2 class="visually-hidden">Messages</h2>

  <div
    class="messages"
    bind:this={messagesElement}
    role="log"
    aria-label="Conversation messages"
    aria-live="polite"
    aria-relevant="additions"
    onscroll={handleMessagesScroll}
  >
    {@render children()}
  </div>
  {#if showJumpToLatest}
    <button
      class="jump-to-latest"
      aria-label={newMessagesBelow > 0
        ? `Jump to latest message, ${newMessagesBelow} new ${newMessagesBelow === 1 ? "message" : "messages"}`
        : "Jump to latest message"}
      title="Jump to latest message"
      onclick={jumpToLatest}
    >
      <Icon name="chevron-down" />
      {#if newMessagesBelow > 0}<span aria-hidden="true">
          {newMessagesBelow}
        </span>{/if}
    </button>
  {/if}
</section>
