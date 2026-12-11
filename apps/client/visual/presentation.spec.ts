import { expect, test } from "@playwright/test";

test.describe("Desktop presentation resize", () => {
  test.use({ hasTouch: false });
  test("keeps a saved video size within a short window and restores it when expanded again", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1100, height: 850 });
    await page.addInitScript(() => {
      localStorage.setItem(
        "sc-call-stage-size",
        JSON.stringify({ width: 700, height: 460 }),
      );
    });
    await page.goto("/visual/ui-preview.html?stream=1&preview=both");
    const stage = page.locator(".call-stage");
    await expect(stage).toHaveCSS("height", "460px");
    await page.setViewportSize({ width: 720, height: 360 });
    await expect
      .poll(async () => (await stage.boundingBox())?.height)
      .toBeLessThanOrEqual(216);
    await page.setViewportSize({ width: 1100, height: 850 });
    await expect(stage).toHaveCSS("height", "460px");
  });
});

test("landscape stream chat leaves room for video and the keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.addInitScript(() => {
    Object.defineProperties(screen, {
      width: { value: 844 },
      height: { value: 390 },
    });
  });
  await page.goto("/visual/ui-preview.html?stream=1&preview=both");

  const stage = page.locator(".call-stage");
  const controls = page.locator(".stream-stage-controls");
  const incoming = page.getByLabel("Incoming presentation stream");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(incoming).toBeVisible();
  await incoming.evaluate((element) => {
    element.dataset["streamIdentity"] = "original";
  });
  await expect(input).toBeVisible();
  await expect(controls).toHaveCSS("opacity", "0");
  await stage.tap({ position: { x: 40, y: 100 } });
  await controls.getByRole("button", { name: "Enter full screen" }).tap();
  await expect(input).toBeHidden();
  await controls.getByRole("button", { name: "Open messages" }).tap();
  await expect(input).toBeVisible();
  const videoBox = (await stage.boundingBox())!;
  const chatBox = (await page.locator("#stream-chat").boundingBox())!;
  expect(videoBox.x + videoBox.width).toBeLessThanOrEqual(chatBox.x + 1);

  await input.fill("Watching with you");
  await controls.getByRole("button", { name: "Sharing controls" }).tap();
  const sharing = page.getByRole("complementary", { name: "Sharing controls" });
  await expect(input).toBeHidden();
  expect((await sharing.boundingBox())!.x).toBeCloseTo(chatBox.x, 0);
  await sharing.getByRole("button", { name: "Close sharing controls" }).tap();
  await expect(input).toHaveValue("Watching with you");

  await controls.getByRole("button", { name: "Open settings" }).tap();
  const settings = page.locator("#settings-sidebar");
  await expect(settings).toBeVisible();
  await expect(input).toBeHidden();
  const settingsBox = (await settings.boundingBox())!;
  expect(settingsBox.x).toBeCloseTo(chatBox.x, 0);
  await settings.getByRole("button", { name: "Close settings" }).tap();
  await expect(input).toHaveValue("Watching with you");
  await expect(page.locator("#stage-settings-toggle")).toBeFocused();

  await input.focus();
  await page.setViewportSize({ width: 844, height: 150 });
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(incoming).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Close messages" }).tap();
  await expect(input).toBeHidden();
  await expect(incoming).toHaveAttribute("data-stream-identity", "original");
  await controls.getByRole("button", { name: "Open messages" }).tap();
  await expect(input).toHaveValue("Watching with you");
  await stage.tap({ position: { x: 40, y: 75 } });
  await controls.getByRole("button", { name: "Exit full screen" }).tap();
  await expect(page.locator(".communications-page")).not.toHaveClass(
    /presentation-mode/,
  );
  await expect(incoming).toHaveAttribute("data-stream-identity", "original");
});

test("portrait keeps messages below the video and settings at the right edge", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperties(screen, {
      width: { value: 390 },
      height: { value: 844 },
    });
  });
  await page.goto("/visual/ui-preview.html?stream=1&preview=both");
  const stage = page.locator(".call-stage");
  await stage.tap({ position: { x: 50, y: 100 } });
  await page.getByRole("button", { name: "Enter full screen" }).tap();
  await page.getByRole("button", { name: "Open messages" }).tap();
  const chat = page.getByRole("complementary", { name: "Messages" });
  const endPresentation = await page
    .getByRole("button", { name: "End presentation" })
    .boundingBox();
  expect(endPresentation?.width).toBeGreaterThanOrEqual(44);
  expect(endPresentation?.height).toBeGreaterThanOrEqual(44);
  const videoBox = (await stage.boundingBox())!;
  const chatBox = (await chat.boundingBox())!;
  expect(chatBox.y).toBeGreaterThanOrEqual(videoBox.y + videoBox.height - 1);
  expect(chatBox.width).toBeCloseTo(videoBox.width, 0);

  await page.locator("#stage-settings-toggle").tap();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  const settingsBox = (await settings.boundingBox())!;
  expect(settingsBox.x).toBeGreaterThan(0);
  expect(settingsBox.x + settingsBox.width).toBeCloseTo(390, 0);
  await settings.getByRole("button", { name: "Close settings" }).tap();
  await expect(chat).toBeVisible();
  await page.getByRole("button", { name: "Exit full screen" }).tap();
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeVisible();
  expect((await input.boundingBox())!.y).toBeGreaterThan(
    (await stage.boundingBox())!.y + (await stage.boundingBox())!.height,
  );
});
