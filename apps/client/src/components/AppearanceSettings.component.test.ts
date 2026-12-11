import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import AppearanceSettings from "./AppearanceSettings.svelte";

describe("AppearanceSettings", () => {
  it("offers additional themes and persistent interface sizing choices", async () => {
    const onappearancechange = vi.fn();
    const view = render(AppearanceSettings, { onappearancechange });
    await fireEvent.click(view.getByText("Rose theme · 100%"));

    const midnight = view.getByRole("button", { name: /^Ink/ });
    const scale = view.getByRole("slider", { name: "Interface size" });
    await fireEvent.click(midnight);
    await fireEvent.input(scale, { target: { value: "3" } });

    expect(midnight.getAttribute("aria-pressed")).toBe("true");
    expect(scale.getAttribute("aria-valuetext")).toBe("125%");
    expect(onappearancechange).toHaveBeenCalledTimes(1);
    await fireEvent.change(scale);
    expect(onappearancechange).toHaveBeenCalledTimes(2);
    expect(view.getByRole("button", { name: /Plum/ })).toBeTruthy();
    expect(view.getByRole("button", { name: /Clay/ })).toBeTruthy();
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
    await fireEvent.click(view.getByText("Pine theme · 90%"));

    await fireEvent.click(
      view.getByRole("button", { name: "Reset appearance" }),
    );

    expect(
      view.getByRole("button", { name: /^Rose/ }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      view
        .getByRole("slider", { name: "Interface size" })
        .getAttribute("aria-valuetext"),
    ).toBe("100%");
    expect(
      view
        .getByRole("button", { name: "Purple highlights" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(onappearancechange).toHaveBeenCalledTimes(1);
  });
});

describe("custom appearance", () => {
  it("selects custom colors and restores Rose and accent presets", async () => {
    const onappearancechange = vi.fn();
    const view = render(AppearanceSettings, {
      themeMode: "rose",
      onappearancechange,
    });
    await fireEvent.click(view.getByText("Rose theme · 100%"));
    expect((view.getByLabelText("Base color") as HTMLInputElement).value).toBe(
      "#fffbf9",
    );
    await fireEvent.input(view.getByLabelText("Base color"), {
      target: { value: "#183039" },
    });
    await fireEvent.input(view.getByLabelText("Accent color"), {
      target: { value: "#ffffff" },
    });
    expect(onappearancechange).not.toHaveBeenCalled();
    await fireEvent.change(view.getByLabelText("Base color"));
    await fireEvent.change(view.getByLabelText("Accent color"));
    expect(view.getByText("Custom theme · 100%")).toBeTruthy();
    expect(
      view.getByRole("button", { name: /^Rose/ }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      view
        .getByRole("button", { name: "Purple highlights" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    await fireEvent.click(view.getByRole("button", { name: "Use theme" }));
    await fireEvent.click(view.getByRole("button", { name: "Use preset" }));
    expect(view.getByText("Rose theme · 100%")).toBeTruthy();
    expect(
      view.getByRole("button", { name: "Use theme" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(onappearancechange).toHaveBeenCalledTimes(4);
  });
});
