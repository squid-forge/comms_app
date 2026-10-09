import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import BackgroundMessagingSettings from "./BackgroundMessagingSettings.svelte";

const native = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../platform/tauri", () => ({
  androidBackgroundMessaging: native.request,
}));

describe("background messaging consent", () => {
  beforeEach(() => native.request.mockReset());

  it("queries status without enabling messaging until the user clicks", async () => {
    native.request
      .mockResolvedValueOnce({ enabled: false })
      .mockResolvedValueOnce({ enabled: true });
    const view = render(BackgroundMessagingSettings);
    const enable = await view.findByRole("button", {
      name: "Enable background messaging",
    });
    await waitFor(() => expect(enable.hasAttribute("disabled")).toBe(false));
    expect(native.request).toHaveBeenCalledExactlyOnceWith();
    await fireEvent.click(enable);
    await waitFor(() => expect(view.getByText("Running")).toBeTruthy());
    expect(native.request).toHaveBeenLastCalledWith(true);
  });

  it("shows permission denial without claiming messaging is running", async () => {
    native.request
      .mockResolvedValueOnce({ enabled: false })
      .mockRejectedValueOnce(new Error("Allow notifications first"));
    const view = render(BackgroundMessagingSettings);
    await waitFor(() =>
      expect(
        view
          .getByRole("button", { name: "Enable background messaging" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    await fireEvent.click(
      view.getByRole("button", { name: "Enable background messaging" }),
    );
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain(
        "Allow notifications first",
      ),
    );
    expect(view.queryByText("Running")).toBeNull();
  });
});
