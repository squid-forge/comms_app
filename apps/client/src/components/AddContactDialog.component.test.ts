import { fireEvent, render, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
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
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("releases camera permission that arrives after closing the pairing dialog", async () => {
    const stop = vi.fn();
    let grant!: (stream: MediaStream) => void;
    const pending = new Promise<MediaStream>((resolve) => {
      grant = resolve;
    });
    const getUserMedia = vi.fn(() => pending);
    vi.stubGlobal("navigator", {
      ...navigator,
      mediaDevices: { getUserMedia },
    });
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));
    await fireEvent.click(view.getByRole("button", { name: "Scan QR" }));
    expect(view.getAllByRole("button", { name: "Stop scanning" })).toHaveLength(
      1,
    );
    view.unmount();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  });

  it("requires a private contact name and pairs with the other app's link", async () => {
    const qrCode = vi.spyOn(api, "qrCode").mockResolvedValue({
      span: 29,
      path: "M4 4h1v1h-1z",
    });
    const onpair = vi.fn(() => Promise.resolve(true));
    const view = renderDialog(onpair);

    expect(
      (view.getByRole("button", { name: "Pair contact" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await fireEvent.input(view.getByLabelText("Contact name"), {
      target: { value: "Casey" },
    });
    await fireEvent.input(view.getByLabelText("Contact’s pairing link"), {
      target: { value: "securecomms://connect?profile=theirs" },
    });
    await fireEvent.click(view.getByRole("button", { name: "Pair contact" }));

    await waitFor(() =>
      expect(onpair).toHaveBeenCalledWith(
        "securecomms://connect?profile=theirs",
      ),
    );
    expect(view.getByText("Saved as").textContent).toContain("Casey");
    expect(view.getByRole("button", { name: "Copy my link" })).toBeTruthy();
    await fireEvent.click(view.getByRole("button", { name: "Show QR" }));
    const viewer = await view.findByRole("dialog", { name: "Pairing QR code" });
    expect(within(viewer).getByRole("img")).toBeTruthy();
    expect(qrCode).toHaveBeenCalledWith("securecomms://connect?profile=mine");
  });

  it("only offers an outgoing link during verification if setup retained one", () => {
    const view = render(AddContactDialog, {
      initialStep: 2,
      verificationCode: "ABCD EFGH",
      onpair: vi.fn(),
      onverify: vi.fn(),
    });
    expect(view.queryByRole("button", { name: "Copy my link" })).toBeNull();
    expect(view.queryByRole("button", { name: "Show QR" })).toBeNull();
    expect(view.getByRole("button", { name: "Copy code" })).toBeTruthy();
  });

  it("rejects this instance's own link before contacting the backend", async () => {
    const onpair = vi.fn(() => Promise.resolve(true));
    const view = renderDialog(onpair);

    await fireEvent.input(view.getByLabelText("Contact name"), {
      target: { value: "Casey" },
    });
    await fireEvent.input(view.getByLabelText("Contact’s pairing link"), {
      target: { value: "securecomms://connect?profile=mine" },
    });
    await fireEvent.click(view.getByRole("button", { name: "Pair contact" }));

    expect(onpair).not.toHaveBeenCalled();
    expect(view.getByText(/pairing link belongs to your app/i)).toBeTruthy();
  });

  it("shares the current one-use link through the operating system", async () => {
    const share = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, share });
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));

    await fireEvent.click(view.getByRole("button", { name: "Share link" }));

    expect(share).toHaveBeenCalledWith({
      title: "Contact link",
      text: "securecomms://connect?profile=mine",
    });
  });

  it("expands the QR code into a large viewer and returns to the UI", async () => {
    vi.spyOn(api, "qrCode").mockResolvedValue({
      span: 25,
      path: "M0 0h1v1h-1z",
    });
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));

    await fireEvent.click(view.getByRole("button", { name: "Show QR" }));
    const expand = await view.findByRole("button", { name: "Expand QR code" });
    await fireEvent.click(expand);

    const viewer = view.getByRole("dialog", { name: "Pairing QR code" });
    expect(viewer).toBeTruthy();
    // The whole code stays visible; there are no zoom controls to clip it.
    expect(within(viewer).getByRole("img")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Zoom in" })).toBeNull();
    expect(view.queryByRole("button", { name: "Zoom out" })).toBeNull();

    await fireEvent.click(
      within(viewer).getByRole("button", { name: "Close" }),
    );
    expect(view.queryByRole("dialog", { name: "Pairing QR code" })).toBeNull();
  });

  it("offers a scan resize slider on the camera preview", async () => {
    const stop = vi.fn();
    vi.stubGlobal("navigator", {
      ...navigator,
      mediaDevices: {
        getUserMedia: vi.fn(() =>
          Promise.resolve({
            getTracks: () => [{ stop }],
          } as unknown as MediaStream),
        ),
      },
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve(),
    );
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));

    await fireEvent.click(view.getByRole("button", { name: "Scan QR" }));
    const slider = await view.findByLabelText("Scan size");
    expect((slider as HTMLInputElement).value).toBe("100");
    await fireEvent.input(slider, { target: { value: "150" } });
    expect((slider as HTMLInputElement).value).toBe("150");

    await fireEvent(window, new Event("secure-comms-background"));
    expect(stop).toHaveBeenCalledOnce();
    expect(view.queryByLabelText("Scan size")).toBeNull();
  });

  it("rejects non-image files with guidance when scanning an image", async () => {
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));
    const input = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.accept).toBe("image/*");

    const file = new File(["not an image"], "notes.txt", {
      type: "text/plain",
    });
    await fireEvent.change(input, { target: { files: [file] } });

    expect(
      view.getByText("Choose an image file containing the QR code."),
    ).toBeTruthy();
    expect(view.container.querySelector("img.qr-scan-image")).toBeNull();
  });

  it("previews a chosen image with resize and rescan controls", async () => {
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 300;
      naturalHeight = 300;
      set src(_value: string) {
        setTimeout(() => this.onload?.(), 0);
      }
    }
    vi.stubGlobal("Image", FakeImage);
    const revoke = vi.fn();
    class FakeUrl extends URL {
      static override createObjectURL = () => "blob:scan-fixture";
      static override revokeObjectURL = revoke;
    }
    vi.stubGlobal("URL", FakeUrl);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: () => ({
        data: new Uint8ClampedArray(300 * 300 * 4),
      }),
    } as unknown as CanvasRenderingContext2D);
    const scan = vi.spyOn(api, "qrScan").mockResolvedValue({ text: null });
    const view = renderDialog(vi.fn(() => Promise.resolve(true)));

    const input = view.container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(["png-bytes"], "code.png", { type: "image/png" });
    await fireEvent.change(input, { target: { files: [file] } });

    const preview = await view.findByAltText("QR code chosen for scanning");
    expect(preview.getAttribute("src")).toBe("blob:scan-fixture");
    expect(view.getByRole("button", { name: "Rescan image" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Remove image" })).toBeTruthy();
    expect(view.getByLabelText("Scan size")).toBeTruthy();
    await waitFor(() =>
      expect(view.getByRole("status").textContent).toMatch(/no QR code found/i),
    );
    expect(scan).toHaveBeenCalledTimes(2);

    await fireEvent.click(view.getByRole("button", { name: "Remove image" }));
    expect(view.queryByAltText("QR code chosen for scanning")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:scan-fixture");
  });
});
