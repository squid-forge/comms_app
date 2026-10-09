export type ConversationClearScope = "local" | "both";

interface ConversationClearResult {
  persistenceWarning?: string;
}

interface ConversationClearOptions {
  api: {
    clearConversationLocal: () => Promise<ConversationClearResult>;
    clearConversationBoth: () => Promise<ConversationClearResult>;
  };
  hasPairing: boolean;
  canClearBoth: boolean;
  busy: boolean;
  isCurrent: () => boolean;
  confirmAction: (message: string) => Promise<boolean>;
  setBusy: (scope: ConversationClearScope | "") => void;
  clearClientState: () => Promise<void>;
  run: (action: () => Promise<unknown>) => Promise<unknown>;
  notify: (message: string, level?: "ok" | "error") => void;
}

const copy = {
  local: {
    prompt:
      "Clear this conversation’s messages, metadata, and cached files from this device? Exported files, the contact, identity verification, and your session will remain.",
    complete:
      "Conversation data cleared from this device. Pairing and session retained.",
  },
  both: {
    prompt:
      "Clear this conversation’s messages, metadata, and cached files from both online devices? Exported files, pairing, and sessions will remain.",
    complete: "Conversation data cleared on both devices. Session retained.",
  },
} as const;

export async function clearConversationData(
  scope: ConversationClearScope,
  options: ConversationClearOptions,
) {
  if (
    options.busy ||
    !options.hasPairing ||
    (scope === "both" && !options.canClearBoth)
  )
    return;
  if (
    !(await options.confirmAction(copy[scope].prompt)) ||
    !options.isCurrent()
  )
    return;

  options.setBusy(scope);
  try {
    await options.run(async () => {
      const result =
        scope === "local"
          ? await options.api.clearConversationLocal()
          : await options.api.clearConversationBoth();
      if (!options.isCurrent()) return;
      if (result.persistenceWarning) {
        options.notify(result.persistenceWarning, "error");
        return;
      }
      await options.clearClientState();
      if (options.isCurrent()) options.notify(copy[scope].complete, "ok");
    });
  } finally {
    options.setBusy("");
  }
}
