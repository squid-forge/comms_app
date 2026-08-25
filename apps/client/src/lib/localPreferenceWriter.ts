import { writeAppearance, type AppearancePreferences } from "./appearance.ts";
import { writeFilePrivacyPreferences } from "./filePrivacy.ts";

export interface PreferenceLog {
  level: "info" | "warning";
  area: "appearance" | "preferences";
  message: string;
  detail: unknown;
}

type RecordPreferenceLog = (entry: PreferenceLog) => void;

export function persistAppearancePreferences(
  storage: Pick<Storage, "setItem">,
  preferences: AppearancePreferences,
  record: RecordPreferenceLog,
): void {
  try {
    writeAppearance(storage, preferences);
  } catch (error) {
    record({
      level: "warning",
      area: "appearance",
      message: "Appearance preferences could not be saved",
      detail: error,
    });
  }
}

export function persistFilePrivacyPreference(
  storage: Pick<Storage, "setItem">,
  removeMetadataBeforeSending: boolean,
  record: RecordPreferenceLog,
): void {
  try {
    writeFilePrivacyPreferences(storage, { removeMetadataBeforeSending });
    record({
      level: "info",
      area: "preferences",
      message: "File metadata removal preference changed",
      detail: removeMetadataBeforeSending
        ? "Embedded image cleaning enabled; transport metadata normalization remains enabled."
        : "Embedded image cleaning disabled; transport metadata normalization remains enabled.",
    });
  } catch (error) {
    record({
      level: "warning",
      area: "preferences",
      message: "File privacy preferences could not be saved",
      detail: error,
    });
  }
}
