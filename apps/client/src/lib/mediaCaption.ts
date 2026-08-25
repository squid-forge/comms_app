import { sanitizeFreeText } from "./sanitize.ts";
import { isRecord } from "./validation.ts";
import type { MediaCaption as ProtocolMediaCaption } from "./generated/protocol";

export const MAX_LIVE_CAPTION_CHARS = 500;

export interface LiveCaption extends ProtocolMediaCaption {
  language: string;
}

const LANGUAGE_TAG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u;

export function createLiveCaption(
  text: string,
  sequence: number,
  language = "",
): LiveCaption {
  const normalized = sanitizeFreeText(text, MAX_LIVE_CAPTION_CHARS).trim();
  if (!normalized) throw new Error("Enter caption text before sending");
  if (!Number.isSafeInteger(sequence) || sequence <= 0)
    throw new Error("Caption sequence is invalid");
  if (language && (language.length > 35 || !LANGUAGE_TAG.test(language)))
    throw new Error("Caption language tag is invalid");
  return { sequence, text: normalized, language };
}

export function parseLiveCaption(
  value: unknown,
  latestSequence: number,
): LiveCaption | null {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.sequence) ||
    Number(value.sequence) <= latestSequence ||
    typeof value.text !== "string" ||
    [...value.text].length > MAX_LIVE_CAPTION_CHARS ||
    (typeof value.language !== "undefined" &&
      typeof value.language !== "string")
  )
    return null;
  try {
    return createLiveCaption(
      value.text,
      Number(value.sequence),
      typeof value.language === "string" ? value.language : "",
    );
  } catch {
    return null;
  }
}
