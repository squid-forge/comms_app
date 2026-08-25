export const FILE_PRIVACY_PREFERENCES_KEY =
  "secure-comms-file-privacy-preferences";

export interface FilePrivacyPreferences {
  removeMetadataBeforeSending: boolean;
}

export const DEFAULT_FILE_PRIVACY_PREFERENCES: FilePrivacyPreferences = {
  removeMetadataBeforeSending: true,
};

export function parseFilePrivacyPreferences(
  raw: string | null,
): FilePrivacyPreferences {
  if (!raw) return { ...DEFAULT_FILE_PRIVACY_PREFERENCES };
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    return {
      removeMetadataBeforeSending:
        typeof value.removeMetadataBeforeSending === "boolean"
          ? value.removeMetadataBeforeSending
          : DEFAULT_FILE_PRIVACY_PREFERENCES.removeMetadataBeforeSending,
    };
  } catch {
    return { ...DEFAULT_FILE_PRIVACY_PREFERENCES };
  }
}

export function readFilePrivacyPreferences(
  storage: Pick<Storage, "getItem">,
): FilePrivacyPreferences {
  return parseFilePrivacyPreferences(
    storage.getItem(FILE_PRIVACY_PREFERENCES_KEY),
  );
}

export function writeFilePrivacyPreferences(
  storage: Pick<Storage, "setItem">,
  preferences: FilePrivacyPreferences,
): void {
  storage.setItem(FILE_PRIVACY_PREFERENCES_KEY, JSON.stringify(preferences));
}
