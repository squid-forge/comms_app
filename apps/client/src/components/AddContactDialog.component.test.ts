import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import AddContactDialog from "./AddContactDialog.svelte";

function renderDialog(onpair: (link: string) => Promise<boolean>) {
  return render(AddContactDialog, {
    handshake: "securecomms://connect?profile=mine",
    verificationCode: "ABCD EFGH",
    onpair,
    onverify: () => Promise.resolve(true),
  });
}

describe("AddContactDialog", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the name in the other app's one-use link", async () => {
    const onpair = vi.fn(() => Promise.resolve(true));
    const view = renderDialog(onpair);

    await fireEvent.input(
      view.getByLabelText("Contact’s secret pairing link"),
      { target: { value: "securecomms://connect?profile=theirs" } },
    );
    await fireEvent.click(view.getByRole("button", { name: "Pair contact" }));

    await waitFor(() =>
      expect(onpair).toHaveBeenCalledWith(
        "securecomms://connect?profile=theirs",
      ),
    );
    expect(view.queryByLabelText("Contact name (optional)")).toBeNull();
  });

  it("rejects this instance's own link before contacting the backend", async () => {
    const onpair = vi.fn(() => Promise.resolve(true));
    const view = renderDialog(onpair);

    await fireEvent.input(
      view.getByLabelText("Contact’s secret pairing link"),
      { target: { value: "securecomms://connect?profile=mine" } },
    );
    await fireEvent.click(view.getByRole("button", { name: "Pair contact" }));

    expect(onpair).not.toHaveBeenCalled();
    expect(view.getByText(/this app’s own pairing link/i)).toBeTruthy();
  });

  it("shares the current one-use link through the operating system", async () => {
    const share = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, share });
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));

    await fireEvent.click(view.getByRole("button", { name: "Share link" }));

    expect(share).toHaveBeenCalledWith({
      title: "Comms App contact link",
      text: "securecomms://connect?profile=mine",
    });
  });
});
