import { expect, test, type Page } from "@playwright/test";
import { THEME_OPTIONS, UI_SCALE_OPTIONS } from "../src/lib/appearance";

const themes = THEME_OPTIONS.map((option) => option.value).filter(
  (theme) => theme !== "system",
);
const scales = UI_SCALE_OPTIONS.map((option) => option.value);

test("icon-only controls stay centered at desktop and mobile text sizes", async ({
  page,
}) => {
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const scale of ["compact", "maximum"]) {
      await page.goto(`/visual/ui-preview.html?scale=${scale}`);
      const controls = page.locator(
        ".icon-button:visible, .composer-send:visible, .attach-button:visible, .voice-button:visible",
      );
      await expect(
        page.getByRole("textbox", { name: "Message", exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Preview release-preview.png" })
        .click();
      await expect(
        page
          .locator(".viewer-panel")
          .getByRole("button", { name: "Close preview" }),
      ).toBeVisible();
      expect(await controls.count()).toBeGreaterThanOrEqual(3);
      for (const control of await controls.all()) {
        const button = await control.boundingBox();
        const icon = await control.locator("svg.ui-icon").boundingBox();
        expect(icon).not.toBeNull();
        expect(
          Math.abs(button!.x + button!.width / 2 - icon!.x - icon!.width / 2),
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(button!.y + button!.height / 2 - icon!.y - icon!.height / 2),
        ).toBeLessThanOrEqual(1);
      }
    }
  }
});

test("unpaired guidance and contact actions stay centered on a narrow screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/visual/ui-preview.html?unpaired=1");
  const guidance = page.locator(".empty-state");
  await expect(guidance.getByText("Choose a contact")).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveCount(0);
  const body = await page.locator(".messages").boundingBox();
  const box = await guidance.boundingBox();
  expect(
    Math.abs(box!.y + box!.height / 2 - (body!.y + body!.height / 2)),
  ).toBeLessThan(35);
  await expect(
    guidance.getByRole("button", { name: "Add contact", exact: true }),
  ).toBeVisible();
  await guidance
    .getByRole("button", { name: "View contacts", exact: true })
    .click();
  await expect(page.locator("#contacts-sidebar")).toBeVisible();
});

test("message text has enough line height with large text and a keyboard-sized viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 360 });
  await page.goto("/visual/ui-preview.html?scale=maximum");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("A message");
  const metrics = await input.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      height: node.clientHeight,
      required:
        parseFloat(style.lineHeight) +
        parseFloat(style.paddingTop) +
        parseFloat(style.paddingBottom),
      bottom: node.getBoundingClientRect().bottom,
    };
  });
  expect(metrics.height).toBeGreaterThanOrEqual(Math.floor(metrics.required));
  expect(metrics.bottom).toBeLessThanOrEqual(360);
});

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
  await expect(
    page.getByRole("img", { name: "Waiting for traffic" }),
  ).toBeVisible();
  // The connection-speed readout is hideable and restorable.
  await page.getByRole("button", { name: "Hide connection speed" }).click();
  await expect(page.locator(".connection-indicator")).toBeHidden();
  await page.getByRole("button", { name: "Show connection speed" }).click();
  await expect(page.locator(".connection-indicator")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 320, height: 720 });
  await expect(page.locator(".connection-indicator")).toBeVisible();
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
    drawer.getByRole("button", { name: "Add contact" }),
  ).toBeVisible();
  await expect(drawer.getByText("Verified · Open")).toBeVisible();
  await expect(
    drawer.getByRole("button", {
      name: /Previous device Unverified Last activity/,
    }),
  ).toBeVisible();
  await expect(drawer.getByText(/Last activity/).first()).toBeVisible();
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

  for (const selector of [".settings-group-icon", "summary strong"]) {
    const colors = await drawer
      .locator(selector)
      .evaluateAll((elements) =>
        elements.map((element) => getComputedStyle(element).color),
      );
    expect(new Set(colors).size).toBeGreaterThanOrEqual(6);
  }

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
    hasText: "Appearance",
  });
  await appearance.click();
  await expect(
    drawer.getByRole("slider", { name: "Interface size" }),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("appearance slider supports keyboard sizing and the expanded palette", async ({
  page,
}) => {
  await page.goto("/visual/ui-preview.html?panel=settings");
  const drawer = page.locator("#settings-sidebar");
  await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
  const slider = drawer.getByRole("slider", { name: "Interface size" });
  const shell = page.locator(".app-shell");
  await slider.focus();
  await slider.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuetext", "125%");
  await expect(shell).toHaveAttribute("data-ui-scale", "large");
  await slider.press("Home");
  await expect(shell).toHaveAttribute("data-ui-scale", "smallest");
  await slider.press("End");
  await expect(shell).toHaveAttribute("data-ui-scale", "maximum");
  await slider.press("Home");
  await drawer.getByRole("button", { name: "Green highlights" }).click();
  await expect(shell).toHaveAttribute("data-accent", "green");
  await drawer.getByRole("button", { name: /^Ocean/ }).click();
  await expect(shell).toHaveAttribute("data-theme", "ocean");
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
      "Invite to present",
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
  await page.addInitScript(() => {
    localStorage.setItem(
      "sc-media-viewer-size",
      JSON.stringify({ width: 920, height: 560 }),
    );
  });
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
  await preview.click();
  const viewer = page.locator(".viewer-panel");
  await expect(viewer).toHaveCSS("width", "920px");
  await page.setViewportSize({ width: 320, height: 360 });
  await expect
    .poll(async () => (await viewer.boundingBox())?.width)
    .toBeLessThanOrEqual(320);
  await viewer.getByRole("button", { name: "Close preview" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.getByRole("button", { name: "Show stream panel" }).click();
  const panel = page.getByLabel("Presentation controls");
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Start sharing" }),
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
  const localPreview = page.getByLabel("Your sharing preview");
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
  const thumbnail = page.getByLabel("Your sharing preview");
  await expect(sharedIncoming).toBeVisible();
  await expect(thumbnail).toBeVisible();
  const inactiveFrames = page.locator(".call-stage .screen-frame");
  for (let index = 0; index < (await inactiveFrames.count()); index += 1) {
    await expect(inactiveFrames.nth(index)).toBeHidden();
  }
  const resizeGrip = sharedStage.getByRole("separator", {
    name: /resize video window/i,
  });
  await expect(resizeGrip).toBeVisible();
  const [sharedStageBox, incomingBox, thumbnailBox, gripBox] =
    await Promise.all([
      sharedStage.boundingBox(),
      sharedIncoming.boundingBox(),
      thumbnail.boundingBox(),
      resizeGrip.boundingBox(),
    ]);
  if (!sharedStageBox || !incomingBox || !thumbnailBox || !gripBox) {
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
  expect(thumbnailBox.x + thumbnailBox.width + 8).toBeLessThanOrEqual(
    gripBox.x,
  );
  expect(rightInset).toBeLessThanOrEqual(50);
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
    const header = page.locator(".conversation-head");
    await expect(header.locator("img")).toHaveCount(0);
    const composer = page.getByRole("region", { name: "Compose message" });
    await expect(composer).toHaveCSS("padding-top", "6px");
    await expect(composer).toHaveCSS("padding-bottom", "6px");
    await expect
      .poll(() =>
        composer
          .locator("form")
          .evaluate(
            (form) => window.innerHeight - form.getBoundingClientRect().bottom,
          ),
      )
      .toBeCloseTo(6, 0);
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
    await header.getByRole("button", { name: "Open settings" }).click();
    await expect(page.locator("#settings-sidebar")).toBeVisible();
    await expect(
      header.getByRole("button", { name: "Close settings" }),
    ).toBeInViewport({ ratio: 1 });
    await expectNoHorizontalOverflow(page);
  }
});

test("message option menus stay in the viewport and close after actions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const actions = page.getByRole("group", { name: "Message actions" }).first();
  const bubble = actions.locator("..");
  await expect(actions.getByRole("button", { name: "Reply" })).toBeVisible();
  const bodyBounds = await bubble.locator(".message-body").boundingBox();
  const actionsBounds = await actions.boundingBox();
  expect(actionsBounds?.y).toBeGreaterThan(
    (bodyBounds?.y ?? 0) + (bodyBounds?.height ?? 0),
  );
  const trigger = actions.getByLabel("Message options");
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

test("custom colors apply immediately and preset controls restore Rose", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/visual/ui-preview.html?panel=settings&theme=rose");
  const drawer = page.locator("#settings-sidebar");
  await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
  const shell = page.locator(".app-shell");
  await drawer.getByLabel("Base color", { exact: true }).fill("#183039");
  await drawer.getByLabel("Accent color", { exact: true }).fill("#ff00ff");
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await expect(shell).toHaveCSS("--panel", "#183039");
  await expect(drawer.getByRole("button", { name: /^Rose/ })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expectNoHorizontalOverflow(page);
  await drawer.getByRole("button", { name: "Use theme" }).click();
  await drawer.getByRole("button", { name: "Use preset" }).click();
  await expect(shell).toHaveAttribute("data-theme", "rose");
  await expect(shell).toHaveCSS("--panel", "#fffbf9");
  await expect(shell).toHaveAttribute("data-custom-accent", "false");
});

test("button text and icon groups remain centered at small and large UI sizes", async ({
  page,
}) => {
  for (const scale of ["compact", "maximum"]) {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/visual/ui-preview.html?panel=settings&scale=${scale}`);
    const drawer = page.locator("#settings-sidebar");
    await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
    for (const option of await drawer.locator(".theme-option").all()) {
      const button = await option.boundingBox();
      const copy = await option.locator(".option-copy").boundingBox();
      const swatch = await option.locator(".theme-preview").boundingBox();
      expect(
        Math.abs(copy!.x + copy!.width / 2 - button!.x - button!.width / 2),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(swatch!.x + swatch!.width / 2 - button!.x - button!.width / 2),
      ).toBeLessThanOrEqual(1);
    }
    const controls = drawer.locator(
      ".segmented-options button, .accent-options button, .reset-appearance",
    );
    for (const button of await controls.all()) {
      const offsets = await button.evaluate((element) => {
        const content = document.createRange();
        content.selectNodeContents(element);
        const box = element.getBoundingClientRect();
        const group = content.getBoundingClientRect();
        return {
          x: Math.abs(group.x + group.width / 2 - box.x - box.width / 2),
          y: Math.abs(group.y + group.height / 2 - box.y - box.height / 2),
        };
      });
      expect(offsets.x).toBeLessThanOrEqual(1.5);
      expect(offsets.y).toBeLessThanOrEqual(2);
    }
  }
});
