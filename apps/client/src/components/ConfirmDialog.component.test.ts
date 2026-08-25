import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import ConfirmDialog from "./ConfirmDialog.svelte";

interface ConfirmDialogExports {
  ask: (message: string) => Promise<boolean>;
}

function exportsOf(value: unknown): ConfirmDialogExports {
  return value as ConfirmDialogExports;
}

describe("ConfirmDialog", () => {
  it("starts on the safe action and cancels with Escape", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const view = render(ConfirmDialog);
    const answer = exportsOf(view.component as unknown).ask(
      "Delete the encrypted conversation?",
    );

    const dialog = await view.findByRole("dialog");
    expect(view.getByText("Delete the encrypted conversation?")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain("Cancel"),
    );
    await fireEvent.keyDown(dialog, { key: "Escape" });

    await expect(answer).resolves.toBe(false);
    expect(document.body.style.overflow).toBe("");
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("resolves true only from the explicit destructive action", async () => {
    const view = render(ConfirmDialog);
    const answer = exportsOf(view.component as unknown).ask(
      "Remove this file for both peers?",
    );
    await fireEvent.click(await view.findByRole("button", { name: "Confirm" }));
    await expect(answer).resolves.toBe(true);
    expect(view.queryByRole("dialog")).toBeNull();
  });

  it("rejects overlapping prompts and traps keyboard focus", async () => {
    const view = render(ConfirmDialog);
    const component = exportsOf(view.component as unknown);
    const firstAnswer = component.ask("First decision");
    await expect(component.ask("Overlapping decision")).resolves.toBe(false);
    const dialog = await view.findByRole("dialog");
    const cancel = view.getByRole("button", { name: "Cancel" });
    const confirm = view.getByRole("button", { name: "Confirm" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));

    await fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    await fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
    await fireEvent.click(view.getByRole("button", { name: "Cancel action" }));
    await expect(firstAnswer).resolves.toBe(false);
  });

  it("fails a pending prompt closed when its owner unmounts", async () => {
    const view = render(ConfirmDialog);
    const answer = exportsOf(view.component as unknown).ask("Pending decision");
    await view.findByRole("dialog");
    view.unmount();
    await expect(answer).resolves.toBe(false);
  });
});
