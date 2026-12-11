import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../../package.json";
import SettingsSidebar from "./SettingsSidebar.svelte";

describe("SettingsSidebar privacy and diagnostics", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  it("controls pre-send metadata cleaning and copies logs without downloading", async () => {
    const onfileprivacychange = vi.fn();
    const oncopylogs = vi.fn();
    const view = render(SettingsSidebar, {
      onfileprivacychange,
      oncopylogs,
      localStatusOk: true,
      localStatusLabel: "App connected",
      localServiceState: "connected",
      entries: [
        {
          id: "metadata-1",
          timestamp: "2026-08-16T12:00:00Z",
          level: "info",
          area: "files",
          message: "Attachment privacy check complete",
          detail:
            "Removed metadata: text, EXIF.\nRemoved: 2 items (32 B).\nTool: Built-in PNG chunk cleaner.",
        },
      ],
    });

    for (const section of [
      "Profile",
      "Storage and service",
      "Appearance",
      "Privacy",
      "Diagnostics",
      "About",
      "Secure Comms",
    ]) {
      expect(view.getAllByText(section).length).toBeGreaterThan(0);
    }
    expect(view.getByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(view.getByText(`Version ${version}`)).toBeTruthy();
    expect(
      view.getByRole("status", { name: "App connected" }).textContent,
    ).toContain("Connected");

    expect(
      [...view.container.querySelectorAll("details")].every(
        (section) => !section.open,
      ),
    ).toBe(true);
    const privacy = view.getByText("Privacy").closest("details")!;
    privacy.open = true;
    const logs = view.getByText("Diagnostics").closest("details")!;
    logs.open = true;
    const preference = view.getByRole("checkbox", {
      name: /Remove metadata before sharing files/u,
    });
    expect((preference as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(preference);
    expect((preference as HTMLInputElement).checked).toBe(false);
    expect(onfileprivacychange).toHaveBeenCalledTimes(1);
    expect(view.getByText(/Built-in PNG chunk cleaner/u)).toBeTruthy();
    expect(view.getByText(/Removed metadata: text, EXIF\./u)).toBeTruthy();

    await fireEvent.click(view.getByRole("button", { name: "Copy logs" }));
    expect(oncopylogs).toHaveBeenCalledTimes(1);
    expect(view.queryByText(/Download report/u)).toBeNull();
    const events = view.getByRole("tab", { name: /Events/ });
    events.focus();
    await fireEvent.keyDown(events, { key: "End" });
    const errors = view.getByRole("tab", { name: /Errors/ });
    expect(document.activeElement).toBe(errors);
    expect(errors.getAttribute("aria-selected")).toBe("true");
    expect(events.tabIndex).toBe(-1);
    view.unmount();
    const reopened = render(SettingsSidebar);
    expect(
      [...reopened.container.querySelectorAll("details")].every(
        (section) => !section.open,
      ),
    ).toBe(true);
  });
});
