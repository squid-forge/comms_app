import { sanitizeDisplayName } from "./sanitize.ts";
import { isRecord } from "./validation.ts";
import { normalizeLabel } from "./contactManagement.ts";

const MAX_CONTACTS = 64;

const CONTACT_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/;

export interface Contact {
  relationshipId: string;
  pairingId: string;
  nickname: string;
  verified: boolean;
  lastSeenAt: string;
  /** Contact-management label; empty or missing means unlabeled. */
  label?: string;
}

type ContactInput = Omit<Contact, "lastSeenAt"> & {
  lastSeenAt?: string;
};

interface ContactRosterOptions {
  persist: (contacts: Contact[]) => Promise<Contact[]>;
  onChange: (contacts: Contact[]) => void;
  onError?: (error: unknown) => void;
}

export class ContactRoster {
  private readonly persist: ContactRosterOptions["persist"];
  private readonly onChange: ContactRosterOptions["onChange"];
  private readonly onError: NonNullable<ContactRosterOptions["onError"]>;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private version = 0;

  constructor(options: ContactRosterOptions) {
    this.persist = options.persist;
    this.onChange = options.onChange;
    this.onError = options.onError ?? (() => {});
  }

  sync(contacts: unknown): void {
    if (this.pending > 0) return;
    this.onChange(normalizeContacts(contacts));
  }

  update(contacts: Contact[]): void {
    const normalized = normalizeContacts(contacts);
    const version = ++this.version;
    this.pending += 1;
    this.onChange(normalized);
    this.queue = this.queue.then(async () => {
      try {
        const persisted = normalizeContacts(await this.persist(normalized));
        if (version === this.version) this.onChange(persisted);
      } catch (error) {
        this.onError(error);
      } finally {
        this.pending -= 1;
      }
    });
  }

  whenIdle(): Promise<void> {
    return this.queue;
  }
}

export function normalizeContacts(value: unknown): Contact[] {
  if (!Array.isArray(value)) return [];
  const contacts = new Map<string, Contact>();
  for (const candidate of value) {
    const contact = normalizeContact(candidate);
    if (contact) contacts.set(contact.relationshipId, contact);
  }
  return [...contacts.values()]
    .sort((left, right) => {
      const bySeen = right.lastSeenAt.localeCompare(left.lastSeenAt);
      if (bySeen !== 0) return bySeen;
      return left.relationshipId.localeCompare(right.relationshipId);
    })
    .slice(0, MAX_CONTACTS);
}

export function upsertContact(
  contacts: Contact[],
  input: ContactInput,
): Contact[] {
  const normalized = normalizeContact({
    ...input,
    lastSeenAt: input.lastSeenAt || new Date().toISOString(),
  });
  if (!normalized) return contacts;
  return normalizeContacts([
    normalized,
    ...contacts.filter(
      (contact) => contact.relationshipId !== normalized.relationshipId,
    ),
  ]);
}

export function withoutContact(
  contacts: Contact[],
  relationshipId: string,
): Contact[] {
  return contacts.filter(
    (contact) => contact.relationshipId !== relationshipId,
  );
}

export function formatVerificationCode(pairingId: string): string {
  return (pairingId.slice(0, 16).match(/.{1,4}/gu) || []).join(" ");
}

export function contactInitials(nickname: string): string {
  const words = nickname.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return "?";
  const first = words[0] ?? "";
  const last = words.at(-1) ?? "";
  const initials =
    words.length === 1 ? [...first].slice(0, 1) : [[...first][0], [...last][0]];
  return initials.join("").toLocaleUpperCase();
}

export function avatarHue(seed: string): number {
  let hash = 2166136261;
  for (const character of seed) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16777619);
  }
  return Math.abs(hash) % 360;
}

function normalizeContact(value: unknown): Contact | null {
  if (!isRecord(value)) return null;
  const pairingId =
    typeof value.pairingId === "string" ? value.pairingId.trim() : "";
  const relationshipId =
    typeof value.relationshipId === "string" && value.relationshipId.trim()
      ? value.relationshipId.trim()
      : pairingId;
  const nickname =
    typeof value.nickname === "string"
      ? sanitizeDisplayName(value.nickname)
      : "";
  const lastSeenAt =
    typeof value.lastSeenAt === "string" &&
    Number.isFinite(Date.parse(value.lastSeenAt))
      ? new Date(value.lastSeenAt).toISOString()
      : "";
  // The wire key is `label`; profiles written before the rename keep `group`.
  const label = normalizeLabel(value.label ?? value.group);
  if (
    !CONTACT_ID_PATTERN.test(relationshipId) ||
    !CONTACT_ID_PATTERN.test(pairingId) ||
    !nickname ||
    !lastSeenAt
  )
    return null;
  return {
    relationshipId,
    pairingId,
    nickname,
    verified: value.verified === true,
    lastSeenAt,
    ...(label ? { label } : {}),
  };
}

/** Assign one contact a contact-management label; empty unlabels it. */
export function setContactLabel(
  contacts: Contact[],
  relationshipId: string,
  label: string,
): Contact[] {
  const name = normalizeLabel(label);
  return normalizeContacts(
    contacts.map((contact) =>
      contact.relationshipId === relationshipId
        ? { ...contact, label: name }
        : contact,
    ),
  );
}
