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
  confirmAction: (message: string) => Promise<boolean>;
  setBusy: (scope: ConversationClearScope | "") => void;
  clearClientState: () => Promise<void>;
  run: (action: () => Promise<unknown>) => Promise<unknown>;
  notify: (message: string, level?: "ok" | "error") => void;
}

const copy = {
  local: {
    prompt:
      "Clear this chat's messages, metadata, and app-owned cached files from this device? Exported files, the paired contact, verification, and local app session will remain.",
    complete: "Local chat cache cleared; pairing and session retained",
  },
  both: {
    prompt:
      "Permanently clear this chat's messages, metadata, and app-owned cached files on both online devices? Exported files and the pairing/session token will remain.",
    complete: "Chat data cleared on both devices; session retained",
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
  if (!(await options.confirmAction(copy[scope].prompt))) return;

  options.setBusy(scope);
  try {
    await options.run(async () => {
      const result =
        scope === "local"
          ? await options.api.clearConversationLocal()
          : await options.api.clearConversationBoth();
      if (result.persistenceWarning) {
        options.notify(result.persistenceWarning, "error");
        return;
      }
      await options.clearClientState();
      options.notify(copy[scope].complete, "ok");
    });
  } finally {
    options.setBusy("");
  }
}
