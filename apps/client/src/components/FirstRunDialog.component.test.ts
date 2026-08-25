import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import FirstRunDialog from "./FirstRunDialog.svelte";

describe("FirstRunDialog", () => {
  it("requires and saves the single global display name", async () => {
    const onsave = vi.fn(() => Promise.resolve(true));
    const view = render(FirstRunDialog, { onsave });
    const input = view.getByLabelText("Your name");
    const continueButton = view.getByRole("button", { name: "Continue" });

    expect((continueButton as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(input, { target: { value: "Alice" } });
    await fireEvent.click(continueButton);

    await waitFor(() => expect(onsave).toHaveBeenCalledOnce());
  });
});
