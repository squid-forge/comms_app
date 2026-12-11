import assert from "node:assert/strict";
import test from "node:test";
import {
  ContactRoster,
  avatarHue,
  contactInitials,
  normalizeContacts,
  setContactLabel,
  upsertContact,
  withoutContact,
} from "./contacts.ts";

const storedContact = {
  relationshipId: "rel_abc",
  pairingId: "pairing_abc",
  nickname: "Casey",
  verified: true,
  lastSeenAt: "2026-07-27T10:00:00.000Z",
};

test("contact heads use compact, readable initials", () => {
  assert.equal(contactInitials("River"), "R");
  assert.equal(contactInitials("Previous device"), "PD");
  assert.equal(contactInitials("  Ada   Lovelace  "), "AL");
  assert.equal(contactInitials(""), "?");
});

test("avatar hues are stable, bounded, and spread across names", () => {
  for (const name of ["", "River", "Casey", "Previous device", "你在"]) {
    const hue = avatarHue(name);
    assert.ok(Number.isInteger(hue));
    assert.ok(hue >= 0 && hue < 360);
    assert.equal(avatarHue(name), hue);
  }
  const hues = new Set(
    ["River", "Casey", "Ada", "Mallory", "Kim", "Noor", "Sam"].map(avatarHue),
  );
  assert.ok(hues.size >= 5);
});

test("contacts reject malformed records and never retain extra fields", () => {
  const contacts = normalizeContacts([
    {
      ...storedContact,
      nickname: "  Casey  ",
      pairingLink: "securecomms://must-not-persist",
    },
    {
      pairingId: "../../bad",
      nickname: "Mallory",
      verified: false,
      lastSeenAt: "2026-07-27T10:00:00Z",
    },
  ]);

  assert.deepEqual(contacts, [storedContact]);
  assert.equal("pairingLink" in contacts[0], false);
});

test("upsert keeps one newest entry per relationship across pairing rotation", () => {
  const contacts = upsertContact(
    [
      {
        ...storedContact,
        nickname: "Old name",
        verified: false,
        lastSeenAt: "2026-07-26T10:00:00.000Z",
      },
    ],
    {
      relationshipId: storedContact.relationshipId,
      pairingId: "pairing_rotated",
      nickname: "New name",
      verified: true,
      lastSeenAt: storedContact.lastSeenAt,
    },
  );

  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].pairingId, "pairing_rotated");
  assert.equal(contacts[0].nickname, "New name");
  assert.equal(contacts[0].verified, true);
  assert.deepEqual(withoutContact(contacts, storedContact.relationshipId), []);
});

test("legacy contacts migrate to a pairing-scoped relationship id", () => {
  const legacy = { ...storedContact };
  delete legacy.relationshipId;
  assert.deepEqual(normalizeContacts([legacy]), [
    { ...legacy, relationshipId: legacy.pairingId },
  ]);
});

test("contacts with equal lastSeenAt sort deterministically by relationship id", () => {
  const sameTime = "2026-07-27T10:00:00.000Z";
  const contacts = normalizeContacts([
    {
      relationshipId: "rel_zeta",
      pairingId: "pairing_zeta",
      nickname: "Zeta",
      verified: true,
      lastSeenAt: sameTime,
    },
    {
      relationshipId: "rel_alpha",
      pairingId: "pairing_alpha",
      nickname: "Alpha",
      verified: true,
      lastSeenAt: sameTime,
    },
    {
      relationshipId: "rel_mid",
      pairingId: "pairing_mid",
      nickname: "Mid",
      verified: true,
      lastSeenAt: "2026-07-28T10:00:00.000Z",
    },
  ]);

  assert.deepEqual(
    contacts.map((contact) => contact.relationshipId),
    ["rel_mid", "rel_alpha", "rel_zeta"],
  );
});

test("roster writes are serialized and ignore stale syncs while pending", async () => {
  const persisted = [];
  const changes = [];
  let releaseFirst;
  const firstWrite = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const roster = new ContactRoster({
    persist: async (contacts) => {
      persisted.push(contacts);
      if (persisted.length === 1) await firstWrite;
      return contacts;
    },
    onChange: (contacts) => changes.push(contacts),
  });

  roster.update([storedContact]);
  roster.update([{ ...storedContact, nickname: "Updated" }]);
  roster.sync([{ ...storedContact, nickname: "Stale server copy" }]);
  releaseFirst();
  await roster.whenIdle();

  assert.equal(persisted.length, 2);
  assert.equal(persisted[0][0].nickname, "Casey");
  assert.equal(persisted[1][0].nickname, "Updated");
  assert.equal(changes.at(-1)[0].nickname, "Updated");
});

test("contact-management labels round-trip and read the retired group key", () => {
  const [labeled] = normalizeContacts([
    {
      relationshipId: "rel_a",
      pairingId: "pair_a",
      nickname: "Peer",
      verified: true,
      lastSeenAt: "2026-07-27T10:00:00Z",
      label: " Work ",
    },
  ]);
  assert.equal(labeled.label, "Work");
  // Profiles written before the rename store the label under `group`.
  const [fromGroupKey] = normalizeContacts([
    {
      relationshipId: "rel_b",
      pairingId: "pair_b",
      nickname: "Peer",
      verified: true,
      lastSeenAt: "2026-07-27T10:00:00Z",
      group: "Family",
    },
  ]);
  assert.equal(fromGroupKey.label, "Family");
  const relabeled = setContactLabel([labeled], "rel_a", "");
  assert.equal(relabeled[0].label, undefined);
});
