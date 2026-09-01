import { expect, test, type Page } from "@playwright/test";

const themes = [
  "dark",
  "light",
  "midnight",
  "forest",
  "aurora",
  "sand",
  "sunrise",
];
const scales = [
  "smallest",
  "compact",
  "comfortable",
  "large",
  "extra-large",
  "very-large",
  "maximum",
];

async function expectNoHorizontalOverflow(page: Page) {
  await expect(page.locator("body")).toHaveCSS("margin", "0px");
  const dimensions = await page.evaluate(() => {
    const clientWidth = document.documentElement.clientWidth;
    const offenders = [...document.querySelectorAll<HTMLElement>("body *")]
      .map((element) => ({
        element: `${element.tagName.toLowerCase()}.${element.className}`,
        left: element.getBoundingClientRect().left,
        right: element.getBoundingClientRect().right,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }))
      .filter((element) => element.left < -1 || element.right > clientWidth + 1)
      .slice(0, 12);
    return {
      clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      offenders,
    };
  });
  await test.info().attach("viewport", {
    body: JSON.stringify(dimensions),
    contentType: "application/json",
  });
  expect(
    dimensions.scrollWidth,
    JSON.stringify(dimensions),
  ).toBeLessThanOrEqual(dimensions.clientWidth + 1);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/visual/ui-preview.html");
  await expect(page.getByRole("heading", { name: "River" })).toBeVisible();
});

test("workspace reflows from large desktop to the 320 CSS-pixel zoom equivalent", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(
    page.getByRole("button", { name: "Open contacts" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open settings" }),
  ).toBeVisible();
  await expect(page.locator(".connection-indicator")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 320, height: 720 });
  await expect(page.locator(".connection-indicator")).toBeHidden();
  await expectNoHorizontalOverflow(page);
  await expect(page.getByLabel("Conversation messages")).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toBeVisible();
  await composer.focus();
  await expect(composer).toBeFocused();
  const composerBox = await composer.boundingBox();
  expect(composerBox?.width).toBeGreaterThanOrEqual(120);
  const headerBox = await page.locator(".conversation-head").boundingBox();
  expect(headerBox?.height).toBeLessThanOrEqual(72);
  await expect(
    page
      .locator(".conversation-head")
      .getByRole("button", { name: "Open contacts" }),
  ).toBeVisible();

  for (const name of ["Open contacts", "Open settings"]) {
    const box = await page.getByRole("button", { name }).boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(40);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
});

test("mobile drawers trap focus, close with Escape, and restore their trigger", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const contacts = page.getByRole("button", { name: "Open contacts" });
  await contacts.click();
  const drawer = page.getByRole("dialog", { name: "Contacts" });
  await expect(drawer).toBeVisible();
  await expect(drawer).toBeFocused();
  const contactsClose = drawer.getByRole("button", { name: "Close contacts" });
  await expect(contactsClose).toBeVisible();
  const contactsCloseBox = await contactsClose.boundingBox();
  expect(contactsCloseBox?.width).toBeGreaterThanOrEqual(44);
  expect(contactsCloseBox?.height).toBeGreaterThanOrEqual(44);
  await expect(
    drawer.getByRole("button", { name: "Add trusted contact" }),
  ).toBeVisible();
  await expect(drawer.getByText("Selected conversation")).toBeVisible();
  await expect(
    drawer.getByRole("button", {
      name: /Previous device Saved contact · unverified Last opened/,
    }),
  ).toBeVisible();
  await expect(drawer.getByText(/Last opened/).first()).toBeVisible();
  await expect(drawer.getByText(/Connected/)).toHaveCount(0);
  expect(
    await drawer.evaluate((element) => {
      const workspace = element.closest(".conversation-workspace");
      if (!workspace) return false;
      return (
        Math.abs(
          element.getBoundingClientRect().right -
            workspace.getBoundingClientRect().right,
        ) < 1
      );
    }),
  ).toBe(true);
  await page.keyboard.press("Shift+Tab");
  expect(
    await drawer.evaluate((element) =>
      element.contains(document.activeElement),
    ),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(contacts).toBeFocused();

  const settings = page.getByRole("button", { name: "Open settings" });
  await settings.click();
  const settingsDrawer = page.getByRole("dialog", { name: "Settings" });
  await expect(settingsDrawer).toBeVisible();
  await expect(settingsDrawer).toBeFocused();
  const settingsClose = settingsDrawer.getByRole("button", {
    name: "Close settings",
  });
  await expect(settingsClose).toBeVisible();
  const settingsCloseBox = await settingsClose.boundingBox();
  expect(settingsCloseBox?.width).toBeGreaterThanOrEqual(44);
  expect(settingsCloseBox?.height).toBeGreaterThanOrEqual(44);
  expect(
    await settingsDrawer.evaluate((element) => {
      const workspace = element.closest(".conversation-workspace");
      if (!workspace) return false;
      return (
        Math.abs(
          element.getBoundingClientRect().right -
            workspace.getBoundingClientRect().right,
        ) < 1
      );
    }),
  ).toBe(true);
  await page.keyboard.press("Shift+Tab");
  expect(
    await settingsDrawer.evaluate((element) =>
      element.contains(document.activeElement),
    ),
  ).toBe(true);
  const lastDisclosure = settingsDrawer.locator("summary").last();
  await lastDisclosure.focus();
  await page.keyboard.press("Tab");
  await expect(settingsClose).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
});

test("high-scale mobile and short landscape keep primary work areas usable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/visual/ui-preview.html?scale=maximum");
  const scaledHeader = await page.locator(".conversation-head").boundingBox();
  const scaledComposer = await page
    .getByRole("textbox", { name: "Message", exact: true })
    .boundingBox();
  expect(scaledHeader?.height).toBeLessThanOrEqual(80);
  expect(scaledComposer?.width).toBeGreaterThanOrEqual(120);
  await expect(page.locator(".trust-pill")).toBeVisible();
  expect(
    await page
      .getByRole("textbox", { name: "Message", exact: true })
      .evaluate(
        (element) =>
          (element as HTMLTextAreaElement).scrollHeight -
          (element as HTMLTextAreaElement).clientHeight,
      ),
  ).toBeLessThanOrEqual(2);
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 720, height: 360 });
  await page.goto("/visual/ui-preview.html");
  const landscapeHeader = await page
    .locator(".conversation-head")
    .boundingBox();
  const landscapeMessages = await page
    .getByLabel("Conversation messages")
    .boundingBox();
  expect(landscapeHeader?.height).toBeLessThanOrEqual(72);
  expect(landscapeMessages?.height).toBeGreaterThanOrEqual(140);
  await expectNoHorizontalOverflow(page);
});

test("mobile settings remain above the backdrop and every group expands", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto("/visual/ui-preview.html?panel=settings");
  const drawer = page.getByRole("dialog", { name: "Settings" });
  await expect(drawer).toBeVisible();

  expect(
    await drawer.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const top = document.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2,
      );
      return Boolean(top && element.contains(top));
    }),
  ).toBe(true);

  const appearance = drawer.locator("summary").filter({
    hasText: "Color and scale",
  });
  await appearance.click();
  await expect(
    drawer.getByRole("slider", { name: "Interface size" }),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("desktop side panels stay aligned with the message workspace", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  for (const panel of [
    {
      openName: "Open contacts",
      closeName: "Close contacts",
      selector: "#contacts-sidebar",
    },
    {
      openName: "Open settings",
      closeName: "Close settings",
      selector: "#settings-sidebar",
    },
  ]) {
    await page.getByRole("button", { name: panel.openName }).click();
    const sidebar = page.locator(panel.selector);
    await expect(sidebar).toBeVisible();

    const alignment = await sidebar.evaluate((element) => {
      const workspace = element.closest(".conversation-workspace");
      const messagePane = workspace?.querySelector(".conversation-core");
      if (!workspace || !messagePane) return null;
      const sidebarRect = element.getBoundingClientRect();
      const workspaceRect = workspace.getBoundingClientRect();
      const messageRect = messagePane.getBoundingClientRect();
      return {
        messageTop: Math.abs(messageRect.top - workspaceRect.top),
        messageBottom: Math.abs(messageRect.bottom - workspaceRect.bottom),
        panelTop: Math.abs(sidebarRect.top - messageRect.top),
        panelBottom: Math.abs(sidebarRect.bottom - messageRect.bottom),
        panelRight: Math.abs(sidebarRect.right - workspaceRect.right),
        panelGap: Math.abs(sidebarRect.left - messageRect.right),
      };
    });

    expect(alignment).not.toBeNull();
    for (const difference of Object.values(alignment ?? {})) {
      expect(difference).toBeLessThan(1);
    }
    await sidebar.getByRole("button", { name: panel.closeName }).click();
  }
  await expectNoHorizontalOverflow(page);
});

test("fixed themes and reduced motion retain readable, bounded workspace state", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const theme of themes) {
    await page.goto(`/visual/ui-preview.html?theme=${theme}`);
    const shell = page.locator(".app-shell");
    await expect(shell).toHaveAttribute("data-theme", theme);
    await expectNoHorizontalOverflow(page);
    const motion = await page
      .locator(".presentation-launch")
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          animation: style.animationDuration,
          transition: style.transitionDuration,
        };
      });
    expect(Number.parseFloat(motion.animation)).toBeLessThanOrEqual(0.001);
    expect(
      motion.transition
        .split(", ")
        .every((duration) => Number.parseFloat(duration) <= 0.001),
    ).toBe(true);
  }
});

test("all UI sizes reflow at 320 CSS pixels and preserve touch targets", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  for (const scale of scales) {
    await page.goto(`/visual/ui-preview.html?scale=${scale}`);
    await expect(page.locator(".app-shell")).toHaveAttribute(
      "data-ui-scale",
      scale,
    );
    await expectNoHorizontalOverflow(page);
    for (const name of [
      "Open contacts",
      "Open settings",
      "Start a private stream",
    ]) {
      const box = await page.getByRole("button", { name }).boundingBox();
      expect(box?.height, `${scale}: ${name}`).toBeGreaterThanOrEqual(44);
    }
  }
});

test("image previews stay uncovered and stream controls remain compact", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/visual/ui-preview.html?stream=1");

  const preview = page.getByRole("button", {
    name: "Preview release-preview.png",
  });
  await preview.hover();
  expect(
    await preview.evaluate((element) => ({
      background: getComputedStyle(element).backgroundColor,
      overlay: getComputedStyle(element, "::after").content,
    })),
  ).toEqual({ background: "rgba(0, 0, 0, 0)", overlay: "none" });
  await expect(page.locator(".file-preview img")).toBeVisible();

  await page.getByRole("button", { name: "Show stream panel" }).click();
  const panel = page.getByLabel("Presentation controls");
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Start stream" }),
  ).toBeVisible();
  await expect(panel.getByLabel("Stream quality")).toBeVisible();
  await expect(panel.getByLabel("Live caption")).toHaveCount(0);
  await expect(panel.getByLabel("Stream panel size")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 320, height: 720 });
  await expect(panel).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("presentation previews stay inside the stage without hidden layers", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/visual/ui-preview.html?stream=1&preview=local");

  const localStage = page.locator(".call-stage");
  const incoming = page.getByLabel("Incoming presentation stream");
  const localPreview = page.getByLabel("Your presentation preview");
  await expect(localStage).toBeVisible();
  await expect(incoming).toBeHidden();
  await expect(localPreview).toBeVisible();
  const [localStageBox, localPreviewBox] = await Promise.all([
    localStage.boundingBox(),
    localPreview.boundingBox(),
  ]);
  if (!localStageBox || !localPreviewBox) {
    throw new Error("Local presentation preview has no rendered bounds");
  }
  expect(Math.abs(localPreviewBox.x - localStageBox.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(localPreviewBox.y - localStageBox.y)).toBeLessThanOrEqual(2);
  expect(
    Math.abs(localPreviewBox.width - localStageBox.width),
  ).toBeLessThanOrEqual(2);
  expect(
    Math.abs(localPreviewBox.height - localStageBox.height),
  ).toBeLessThanOrEqual(2);

  await page.goto("/visual/ui-preview.html?stream=1&preview=both");
  const sharedStage = page.locator(".call-stage");
  const sharedIncoming = page.getByLabel("Incoming presentation stream");
  const thumbnail = page.getByLabel("Your presentation preview");
  await expect(sharedIncoming).toBeVisible();
  await expect(thumbnail).toBeVisible();
  const inactiveFrames = page.locator(".call-stage .native-frame");
  for (let index = 0; index < (await inactiveFrames.count()); index += 1) {
    await expect(inactiveFrames.nth(index)).toBeHidden();
  }
  const [sharedStageBox, incomingBox, thumbnailBox] = await Promise.all([
    sharedStage.boundingBox(),
    sharedIncoming.boundingBox(),
    thumbnail.boundingBox(),
  ]);
  if (!sharedStageBox || !incomingBox || !thumbnailBox) {
    throw new Error("Shared presentation previews have no rendered bounds");
  }
  expect(Math.abs(incomingBox.x - sharedStageBox.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(incomingBox.y - sharedStageBox.y)).toBeLessThanOrEqual(2);
  expect(
    Math.abs(incomingBox.width - sharedStageBox.width),
  ).toBeLessThanOrEqual(2);
  expect(
    Math.abs(incomingBox.height - sharedStageBox.height),
  ).toBeLessThanOrEqual(2);
  expect(thumbnailBox.width).toBeLessThan(incomingBox.width / 2);
  expect(thumbnailBox.height).toBeLessThan(incomingBox.height / 2);
  const rightInset =
    sharedStageBox.x +
    sharedStageBox.width -
    thumbnailBox.x -
    thumbnailBox.width;
  const bottomInset =
    sharedStageBox.y +
    sharedStageBox.height -
    thumbnailBox.y -
    thumbnailBox.height;
  expect(rightInset).toBeGreaterThanOrEqual(8);
  expect(rightInset).toBeLessThanOrEqual(14);
  expect(bottomInset).toBeGreaterThanOrEqual(8);
  expect(bottomInset).toBeLessThanOrEqual(14);
});

test("android viewport matrix keeps the workspace usable at common device widths", async ({
  page,
}) => {
  // 360/393/412 cover the common Android WebView widths; 740x360 exercises a
  // short landscape session where vertical space is the scarce resource.
  const androidViewports = [
    { width: 360, height: 740 },
    { width: 393, height: 851 },
    { width: 412, height: 915 },
    { width: 740, height: 360 },
  ];

  for (const viewport of androidViewports) {
    await page.setViewportSize(viewport);
    await page.goto("/visual/ui-preview.html");
    await expectNoHorizontalOverflow(page);

    const composer = page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await expect(composer).toBeVisible();
    const composerBox = await composer.boundingBox();
    expect(composerBox?.width).toBeGreaterThanOrEqual(120);

    const messages = await page
      .getByLabel("Conversation messages")
      .boundingBox();
    expect(messages?.height).toBeGreaterThanOrEqual(140);

    // This suite emulates a coarse primary pointer, so the message-option
    // trigger and its menu rows must meet the 44 CSS-pixel touch target.
    const trigger = page.getByLabel("Message options").first();
    const triggerBox = await trigger.boundingBox();
    expect(triggerBox?.height).toBeGreaterThanOrEqual(44);
    expect(triggerBox?.width).toBeGreaterThanOrEqual(44);

    await trigger.click();
    const menu = page.locator(".file-options-popover[data-positioned='true']");
    await expect(menu).toBeVisible();
    expect(
      await menu.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return (
          bounds.left >= 7 &&
          bounds.right <= window.innerWidth - 7 &&
          bounds.bottom <= window.innerHeight - 7
        );
      }),
    ).toBe(true);
    const menuButtons = menu.getByRole("button");
    const count = await menuButtons.count();
    for (let index = 0; index < count; index += 1) {
      const box = await menuButtons.nth(index).boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
});

test("desktop widths from laptop to ultrawide keep panels docked without overflow", async ({
  page,
}) => {
  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 1920, height: 1080 },
    { width: 2560, height: 1440 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/visual/ui-preview.html");
    await expect(
      page.getByRole("button", { name: "Open contacts" }),
    ).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("button", { name: "Open contacts" }).click();
    const sidebar = page.locator("#contacts-sidebar");
    await expect(sidebar).toBeVisible();
    expect(
      await sidebar.evaluate((element) => {
        const workspace = element.closest(".conversation-workspace");
        if (!workspace) return Number.POSITIVE_INFINITY;
        return Math.abs(
          element.getBoundingClientRect().right -
            workspace.getBoundingClientRect().right,
        );
      }),
    ).toBeLessThan(1);
    await sidebar
      .getByRole("button", { name: "Close contacts" })
      .click()
      .catch(() => {});
    await expectNoHorizontalOverflow(page);
  }
});

test("message option menus stay in the viewport and close after actions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const trigger = page.getByLabel("Message options").first();
  await trigger.click();
  const menu = page.locator(".file-options-popover[data-positioned='true']");
  await expect(menu).toBeVisible();
  expect(
    await menu.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return (
        bounds.top >= 7 &&
        bounds.left >= 7 &&
        bounds.right <= window.innerWidth - 7 &&
        bounds.bottom <= window.innerHeight - 7
      );
    }),
  ).toBe(true);
  await menu.getByRole("button", { name: "Copy text" }).click();
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
});
