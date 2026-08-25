const DEFAULT_MAX_CHARS = 80;
const FREE_TEXT_MAX_CHARS = 8000;
export const CHAT_TEXT_MAX_CHARS = 20_000;

/**
 * Strip control and format characters from a peer-influenced display string.
 *
 * Category `Cf` includes bidi overrides (U+202E, U+202D, U+2066-U+2069) and
 * zero-width characters that can visually masquerade one identity as another or
 * hide trailing text; `Cc` covers control bytes and `Cs` covers unpaired
 * surrogate code units. Valid emoji are complete Unicode code points and remain
 * intact. Whitespace is collapsed and the result is trimmed and capped.
 */
export function sanitizeDisplayName(
  value: string,
  max = DEFAULT_MAX_CHARS,
): string {
  return [...value]
    .filter((character) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(character))
    .slice(0, max)
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Strip bidi overrides, zero-width, surrogate, and separator characters from
 * peer-controlled free text (message bodies, captions, file notes) while
 * preserving the line breaks and tabs a sender legitimately uses to format
 * multi-line chat input. Whitespace is intentionally not collapsed so the
 * rendered text keeps the sender's structure; `<bdi>` still isolates
 * directionality at render time. Embedded NULs are removed entirely.
 */
export function sanitizeFreeText(
  value: string,
  max = FREE_TEXT_MAX_CHARS,
): string {
  return [...value]
    .filter((character) => {
      if (character === "\n" || character === "\r" || character === "\t")
        return true;
      return !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(character);
    })
    .slice(0, max)
    .join("");
}
