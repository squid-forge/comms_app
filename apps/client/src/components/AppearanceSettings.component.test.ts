import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import AppearanceSettings from "./AppearanceSettings.svelte";

describe("AppearanceSettings", () => {
  it("offers additional themes and persistent interface sizing choices", async () => {
    const onappearancechange = vi.fn();
    const view = render(AppearanceSettings, { onappearancechange });
    await fireEvent.click(view.getByText("System theme · 100%"));

    const midnight = view.getByRole("button", { name: /Midnight/ });
    const large = view.getByRole("button", { name: /^Large/ });
    await fireEvent.click(midnight);
    await fireEvent.click(large);

    expect(midnight.getAttribute("aria-pressed")).toBe("true");
    expect(large.getAttribute("aria-pressed")).toBe("true");
    expect(onappearancechange).toHaveBeenCalledTimes(2);
    expect(view.getByRole("button", { name: /Aurora/ })).toBeTruthy();
    expect(view.getByRole("button", { name: /Sunrise/ })).toBeTruthy();
  });

  it("resets every appearance control to the documented defaults", async () => {
    const onappearancechange = vi.fn();
    const view = render(AppearanceSettings, {
      themeMode: "forest",
      accent: "amber",
      contrastMode: "high",
      uiScale: "compact",
      onappearancechange,
    });
    await fireEvent.click(view.getByText("Forest theme · 90%"));

    await fireEvent.click(view.getByRole("button", { name: "Reset" }));

    expect(
      view.getByRole("button", { name: /System/ }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      view
        .getByRole("button", { name: /^Default/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      view
        .getByRole("button", { name: "Blue highlights" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(onappearancechange).toHaveBeenCalledTimes(1);
  });
});
