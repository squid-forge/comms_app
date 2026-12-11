import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_CONTACTS_FILTER,
  UNLABELED_FILTER,
  contactsWithLabel,
  labelCreationError,
  labelOptions,
  normalizeLabel,
  resolveLabelFilter,
  resolveNewLabel,
} from "./contactManagement.ts";

const contact = (relationshipId, label) => ({
  relationshipId,
  pairingId: `pair-${relationshipId}`,
  nickname: relationshipId,
  verified: true,
  lastSeenAt: "2026-07-27T10:00:00Z",
  label,
});

test("label names are trimmed, sanitized, and bounded", () => {
  assert.equal(normalizeLabel("  Work  "), "Work");
  assert.equal(normalizeLabel("bad\u0000\u0007name"), "badname");
  assert.equal(normalizeLabel(42), "");
  assert.equal([...normalizeLabel("x".repeat(99))].length, 40);
});

test("label options are distinct and sorted", () => {
  assert.deepEqual(
    labelOptions([
      contact("a", "Work"),
      contact("b", "Family"),
      contact("c", "Work"),
      contact("d", ""),
    ]),
    ["Family", "Work"],
  );
});

test("label creation resolves to existing names and refuses empty ones", () => {
  // Proposals are normalized before they are applied.
  assert.equal(resolveNewLabel("  Work  ", ["Work", "Family"]), "Work");
  // A near-duplicate selects the existing label instead of creating one.
  assert.equal(resolveNewLabel("work", ["Work", "Family"]), "Work");
  // Distinct names pass through normalized.
  assert.equal(resolveNewLabel(" Friends ", ["Work"]), "Friends");
  // Nothing usable comes back as null so the dialog stays open.
  assert.equal(resolveNewLabel("   ", ["Work"]), null);
  assert.equal(resolveNewLabel(42, ["Work"]), null);
  assert.equal(labelCreationError("  "), "Enter a label name.");
  assert.equal(labelCreationError("Friends"), "");
});

test("label filter falls back to All when its label disappears", () => {
  const contacts = [contact("a", "Work"), contact("b", "")];
  assert.equal(resolveLabelFilter("Work", contacts), "Work");
  assert.equal(resolveLabelFilter("Gone", contacts), ALL_CONTACTS_FILTER);
  // Relabeling the last member of a selected label must not leave the
  // sidebar filtered to an empty list with no active chip.
  const relabeled = [contact("a", "Family"), contact("b", "")];
  assert.equal(resolveLabelFilter("Work", relabeled), ALL_CONTACTS_FILTER);
  assert.equal(
    resolveLabelFilter(UNLABELED_FILTER, relabeled),
    UNLABELED_FILTER,
  );
  assert.equal(
    resolveLabelFilter(ALL_CONTACTS_FILTER, []),
    ALL_CONTACTS_FILTER,
  );
});

test("contact management filters by label without leaking others", () => {
  const contacts = [
    contact("a", "Work"),
    contact("b", "Family"),
    contact("c", ""),
    contact("d", "Work"),
  ];
  assert.deepEqual(
    contactsWithLabel(contacts, "Work").map((entry) => entry.relationshipId),
    ["a", "d"],
  );
  assert.deepEqual(
    contactsWithLabel(contacts, UNLABELED_FILTER).map(
      (entry) => entry.relationshipId,
    ),
    ["c"],
  );
  assert.equal(contactsWithLabel(contacts, ALL_CONTACTS_FILTER).length, 4);
});