import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it } from "vitest";
import ConversationHeader from "./ConversationHeader.svelte";

describe("ConversationHeader connection speed", () => {
  beforeEach(() => localStorage.clear());

  it("hides and restores the connection-speed readout", async () => {
    const view = render(ConversationHeader, {});
    expect(view.getByRole("img", { name: /Waiting for traffic/ })).toBeTruthy();

    await fireEvent.click(
      view.getByRole("button", { name: "Hide connection speed" }),
    );
    expect(view.queryByRole("img", { name: /Waiting for traffic/ })).toBeNull();

    await fireEvent.click(
      view.getByRole("button", { name: "Show connection speed" }),
    );
    expect(view.getByRole("img", { name: /Waiting for traffic/ })).toBeTruthy();
  });

  it("restores a hidden preference from local storage", () => {
    localStorage.setItem("secure-comms-connection-indicator", "hidden");
    const view = render(ConversationHeader, {});
    expect(view.queryByRole("img", { name: /Waiting for traffic/ })).toBeNull();
    expect(
      view.getByRole("button", { name: "Show connection speed" }),
    ).toBeTruthy();
  });

  it("persists hiding the readout", async () => {
    const view = render(ConversationHeader, {});
    await fireEvent.click(
      view.getByRole("button", { name: "Hide connection speed" }),
    );
    expect(localStorage.getItem("secure-comms-connection-indicator")).toBe(
      "hidden",
    );
  });
});
