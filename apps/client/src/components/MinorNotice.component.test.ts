import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import MinorNotice from "./MinorNotice.svelte";

describe("MinorNotice", () => {
  it("keeps an empty polite live region while idle", () => {
    const view = render(MinorNotice);

    const region = view.container.querySelector(".minor-notice");
    expect(region?.getAttribute("role")).toBe("status");
    expect(region?.getAttribute("aria-atomic")).toBe("true");
    expect(region?.textContent ?? "").toBe("");
  });

  it("shows a compact level-tinted confirmation", () => {
    const view = render(MinorNotice, {
      notice: { message: "Display name saved.", level: "ok" },
    });

    const chip = view.getByText("Display name saved.");
    expect(chip.classList.contains("ok")).toBe(true);
    expect(view.container.querySelectorAll("button")).toHaveLength(0);
  });

  it("marks error confirmations for styling", () => {
    const view = render(MinorNotice, {
      notice: { message: "Clipboard access is unavailable.", level: "error" },
    });

    const chip = view.getByText("Clipboard access is unavailable.");
    expect(chip.classList.contains("error")).toBe(true);
  });
});
