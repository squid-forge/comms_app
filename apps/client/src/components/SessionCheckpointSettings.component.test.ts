import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import { api } from "../lib/api";
import SessionCheckpointSettings from "./SessionCheckpointSettings.svelte";

it("refreshes the saved revision when the settings panel is reopened", async () => {
  const status = vi.spyOn(api, "checkpointStatus").mockResolvedValue({
    available: true,
    replacementRevision: "",
    checkpoint: null,
  });
  const view = render(SessionCheckpointSettings);
  const summary = view.getByText("Saved session");
  await fireEvent.click(summary);
  await view.findByRole("button", { name: "Save session" });
  await fireEvent.click(summary);
  await waitFor(() =>
    expect(
      view.queryByRole("button", { name: "Save session", hidden: true }),
    ).toBeNull(),
  );
  await fireEvent.click(summary);
  await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
});

it("requires explicit confirmation before replacing a protected checkpoint without a passphrase", async () => {
  const status = {
    available: true,
    replacementRevision: "protected",
    replacementPassphraseProtected: true,
    checkpoint: null,
  };
  vi.spyOn(api, "checkpointStatus").mockResolvedValueOnce(status);
  const save = vi.spyOn(api, "saveCheckpoint").mockResolvedValueOnce({
    ...status,
    replacementPassphraseProtected: false,
  });
  const view = render(SessionCheckpointSettings);
  await fireEvent.click(view.getByText("Saved session"));
  const replace = await view.findByRole("button", {
    name: "Replace saved session",
  });
  await fireEvent.click(replace);
  expect(save).not.toHaveBeenCalled();
  expect(view.getByRole("alert").textContent).toContain(
    "confirm removing protection",
  );
  await fireEvent.click(
    view.getByRole("checkbox", { name: /remove passphrase protection/i }),
  );
  await fireEvent.click(replace);
  expect(save).toHaveBeenCalledWith("none", {
    expectedRevision: "protected",
    allowProtectionRemoval: true,
  });
});

it("explains locked history and preserves contact indexes after restore", async () => {
  const status = {
    available: true,
    replacementRevision: "protected",
    replacementPassphraseProtected: true,
    historyAvailable: false,
    checkpoint: {
      revision: "protected",
      savedAt: "2026-11-24T12:00:00Z",
      displayName: "You",
      passphraseProtected: true,
      contacts: [
        { nickname: "Empty", fingerprint: "empty", messageCount: 0 },
        { nickname: "Casey", fingerprint: "casey", messageCount: 1 },
      ],
    },
  };
  vi.spyOn(api, "checkpointStatus")
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ ...status, historyAvailable: true });
  const history = vi.spyOn(api, "checkpointHistory").mockResolvedValueOnce({
    messages: [],
    nextBefore: null,
  });
  const view = render(SessionCheckpointSettings);
  const panel = view.getByText("Saved session");
  await fireEvent.click(panel);
  await view.findByText(/restore this saved session with its passphrase/i);
  expect(view.queryByRole("button", { name: "View saved history" })).toBeNull();
  expect(history).not.toHaveBeenCalled();

  await fireEvent.click(panel);
  await fireEvent.click(panel);
  const action = await view.findByRole("button", {
    name: "View saved history",
  });
  expect(view.getByRole("option", { name: "Casey (1)" })).toBeTruthy();
  expect(view.queryByRole("option", { name: /Empty/ })).toBeNull();
  await fireEvent.click(action);
  expect(history).toHaveBeenCalledWith("protected", 1, undefined);
});

it("saves selected history explicitly and pages an authenticated archive", async () => {
  const status = vi.spyOn(api, "checkpointStatus");
  const save = vi.spyOn(api, "saveCheckpoint");
  const history = vi.spyOn(api, "checkpointHistory");
  status.mockResolvedValueOnce({
    available: true,
    replacementRevision: "",
    checkpoint: null,
  });
  save.mockResolvedValue({
    available: true,
    replacementRevision: "first-save",
    checkpoint: {
      revision: "first-save",
      savedAt: "2026-11-24T12:00:00Z",
      displayName: "You",
      contacts: [
        { nickname: "Peer", fingerprint: "fingerprint", messageCount: 51 },
      ],
    },
  });
  history.mockResolvedValueOnce({
    messages: [
      {
        direction: "received",
        timestamp: "Yesterday",
        author: "Peer",
        text: "Recent message",
      },
    ],
    nextBefore: 1,
  });
  history.mockResolvedValue({
    messages: [
      {
        direction: "received",
        timestamp: "Yesterday",
        author: "Peer",
        text: "Older message",
      },
    ],
    nextBefore: null,
  });
  const view = render(SessionCheckpointSettings);
  expect(status).not.toHaveBeenCalled();
  await fireEvent.click(view.getByText("Saved session"));
  const selection = await view.findByLabelText("History to include");
  await fireEvent.change(selection, { target: { value: "active" } });
  expect(save).not.toHaveBeenCalled();
  await fireEvent.click(view.getByRole("button", { name: "Save session" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith("active", { expectedRevision: "" }),
  );
  await fireEvent.click(
    await view.findByRole("button", { name: "View saved history" }),
  );
  await view.findByText("Recent message");
  await fireEvent.click(view.getByRole("button", { name: "Older messages" }));
  await view.findByText("Older message");
  expect(view.queryByText("Recent message")).toBeNull();
  expect(history.mock.calls).toEqual([
    ["first-save", 0, undefined],
    ["first-save", 0, 1],
  ]);
});

it("validates the optional passphrase before sealing the saved session", async () => {
  const status = vi.spyOn(api, "checkpointStatus");
  const save = vi.spyOn(api, "saveCheckpoint");
  status.mockResolvedValueOnce({
    available: true,
    replacementRevision: "",
    checkpoint: null,
  });
  save.mockResolvedValue({
    available: true,
    replacementRevision: "first-save",
    checkpoint: null,
  });
  const view = render(SessionCheckpointSettings);
  await fireEvent.click(view.getByText("Saved session"));
  const passphrase = await view.findByLabelText("Passphrase (optional)");

  // The reveal toggle changes only what is shown (NIST password reveal),
  // never what is stored or sent.
  expect(passphrase.getAttribute("type")).toBe("password");
  await fireEvent.click(view.getByRole("button", { name: "Show passphrase" }));
  expect(passphrase.getAttribute("type")).toBe("text");
  await fireEvent.click(view.getByRole("button", { name: "Hide passphrase" }));
  expect(passphrase.getAttribute("type")).toBe("password");

  // Short passphrases never reach the backend.
  await fireEvent.input(passphrase, { target: { value: "short" } });
  await fireEvent.click(view.getByRole("button", { name: "Save session" }));
  expect(save).not.toHaveBeenCalled();
  expect(view.getByRole("alert").textContent).toContain("at least 8");

  // Mismatched confirmations never reach the backend either.
  await fireEvent.input(passphrase, { target: { value: "correct horse" } });
  const confirm = await view.findByLabelText("Repeat the passphrase");
  await fireEvent.input(confirm, { target: { value: "correct" } });
  await fireEvent.click(view.getByRole("button", { name: "Save session" }));
  expect(save).not.toHaveBeenCalled();
  expect(view.getByRole("alert").textContent).toContain("do not match");

  // A deliberate, matching passphrase seals the checkpoint.
  await fireEvent.input(confirm, { target: { value: "correct horse" } });
  await fireEvent.click(view.getByRole("button", { name: "Save session" }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith("none", {
      expectedRevision: "",
      passphrase: "correct horse",
    }),
  );
});
