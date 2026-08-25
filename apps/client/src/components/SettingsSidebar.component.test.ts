import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
      localStatusLabel: "Local service connected",
      localServiceState: "connected",
      entries: [
        {
          id: "metadata-1",
          timestamp: "2026-08-16T12:00:00Z",
          level: "info",
          area: "files",
          message: "Attachment privacy preparation completed",
          detail: "Tool: Built-in PNG chunk cleaner · removed 2 items.",
        },
      ],
    });

    for (const section of [
      "Your identity",
      "Service and storage",
      "Color and scale",
      "Data and conversation",
      "Software events",
      "Comms App Alpha",
    ]) {
      expect(view.getAllByText(section).length).toBeGreaterThan(0);
    }
    expect(view.getByText("Private preferences for this device")).toBeTruthy();
    expect(
      view.getByRole("status", { name: "Local service connected" }).textContent,
    ).toContain("Ready");

    const preference = view.getByRole("checkbox", {
      name: /Remove metadata before sharing files/u,
    });
    expect((preference as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(preference);
    expect((preference as HTMLInputElement).checked).toBe(false);
    expect(onfileprivacychange).toHaveBeenCalledTimes(1);
    expect(view.getByText(/Built-in PNG chunk cleaner/u)).toBeTruthy();

    await fireEvent.click(view.getByRole("button", { name: "Copy logs" }));
    expect(oncopylogs).toHaveBeenCalledTimes(1);
    expect(view.queryByText(/Download report/u)).toBeNull();
  });
});
