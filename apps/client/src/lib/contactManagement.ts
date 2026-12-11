/**
 * Contact management labels. Labels are stored on each contact in the
 * encrypted backend state, so organization survives restarts without any
 * frontend-only persistence or accounts.
 *
 * Goal: organizing contacts under named labels is an explicit, validated,
 * cancellable action — creating or changing a label never happens as a side
 * effect of moving focus or closing a dialog.
 *
 * Objectives:
 * 1. A new name is committed only by an explicit Create action (or Enter);
 *    blur never writes, and Cancel (or Escape) restores the prior choice.
 * 2. Names are normalized and bounded to 40 characters; empty proposals are
 *    refused, and proposals matching an existing label select that label
 *    instead of creating a near-duplicate.
 * 3. Labels stay on the contact record in encrypted backend state —
 *    the interface keeps no parallel source of truth.
 *
 * Terminology: these are per-contact labels inside "contact management".
 * The word "group" is reserved for the shared-group model in `groups.ts`.
 */
import type { Contact } from "./contacts.ts";

const MAX_LABEL_NAME_CHARS = 40;

export const ALL_CONTACTS_FILTER = "__all__";
export const UNLABELED_FILTER = "__unlabeled__";

export function normalizeLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  const cleaned = [...trimmed]
    .filter((character) => !isControl(character))
    .join("")
    .trim();
  return [...cleaned].slice(0, MAX_LABEL_NAME_CHARS).join("");
}

/** Distinct labels in use, sorted for a stable filter bar. */
export function labelOptions(contacts: Contact[]): string[] {
  const names = new Set<string>();
  for (const contact of contacts) {
    const name = normalizeLabel(contact.label);
    if (name) names.add(name);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

/**
 * Resolve a proposed label name against the names in use. Returns the name to
 * apply — the existing label when the proposal matches one case-insensitively,
 * otherwise the normalized proposal — or `null` when nothing can be applied.
 */
export function resolveNewLabel(
  value: unknown,
  existing: readonly string[],
): string | null {
  const name = normalizeLabel(value);
  if (!name) return null;
  return (
    existing.find(
      (entry) => entry.toLocaleLowerCase() === name.toLocaleLowerCase(),
    ) ?? name
  );
}

/** Inline error for an unusable label name; empty string when usable. */
export function labelCreationError(value: unknown): string {
  return normalizeLabel(value) ? "" : "Enter a label name.";
}

/**
 * Keep the contact-management filter on a chip that still exists. A selected
 * label can disappear when its last contact is removed, renamed, or relabeled;
 * without this the contact list silently filters to empty with no active chip.
 */
export function resolveLabelFilter(
  filter: string,
  contacts: Contact[],
): string {
  if (filter === ALL_CONTACTS_FILTER || filter === UNLABELED_FILTER)
    return filter;
  return labelOptions(contacts).includes(filter) ? filter : ALL_CONTACTS_FILTER;
}

export function contactsWithLabel(
  contacts: Contact[],
  filter: string,
): Contact[] {
  if (filter === ALL_CONTACTS_FILTER) return [...contacts];
  if (filter === UNLABELED_FILTER)
    return contacts.filter((contact) => !normalizeLabel(contact.label));
  return contacts.filter((contact) => normalizeLabel(contact.label) === filter);
}

function isControl(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 32 || code === 127;
}
