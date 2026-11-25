import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import { api } from "../lib/api";
import SessionCheckpointSettings from "./SessionCheckpointSettings.svelte";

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
