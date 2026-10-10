import { expect, test } from "@playwright/test";

test("real app remains interactive when its local service is unavailable", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/**", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Local service unavailable" }),
    }),
  );
  await page.goto("/app.html");
  await expect(
    page.getByRole("button", { name: "Open settings" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.locator("#settings-sidebar")).toBeVisible();
  await page
    .locator("#settings-sidebar summary")
    .filter({ hasText: "Color and scale" })
    .click();
  await expect(page.getByLabel("Base color", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Conversation unavailable", { exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("real app loads settings and preserves reactive appearance changes after reload", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      "/api/client/settings": {
        settings: {
          displayName: "Local user",
          identityConfigured: true,
          peer: {
            label: "Not paired",
            relationshipId: "",
            pairingId: "",
            verified: false,
          },
          storage: { mode: "", gpgRecipient: "" },
          contacts: [],
        },
        protocol: {
          file: { chunkBytes: 524288, batchChunks: 2 },
          media: {
            packetBytes: 65536,
            batchPackets: 2,
            recorderSliceMs: 500,
            maxPendingBlobs: 4,
            maxPartialPackets: 32,
            maxRemoteQueue: 8,
            qualities: [],
          },
        },
      },
      "/api/client/messages": { pairingId: "", messages: [] },
      "/api/client/media-state": { callState: "idle" },
      "/api/files/resume": { resumes: [], outgoingResumes: [] },
      "/api/client/handshake-link": {
        handshakeLink: "securecomms://connect?profile=test",
      },
    };
    return route.fulfill({
      status: path in responses ? 200 : 503,
      contentType: "application/json",
      body: JSON.stringify(responses[path] ?? { error: "Unavailable" }),
    });
  });
  await page.goto("/app.html");
  await expect(
    page.getByText("Loading conversation…", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Open settings" }).click();
  const drawer = page.locator("#settings-sidebar");
  await drawer
    .locator("summary")
    .filter({ hasText: "Color and scale" })
    .click();
  await drawer.getByRole("button", { name: /^Rose/ }).click();
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-theme",
    "rose",
  );
  await drawer.getByLabel("Base color", { exact: true }).fill("#183039");
  await drawer.getByLabel("Accent color", { exact: true }).fill("#ff00ff");
  await expect(page.locator(".app-shell")).toHaveCSS("--panel", "#183039");
  const slider = drawer.getByRole("slider", { name: "Interface size" });
  await slider.focus();
  await slider.press("ArrowRight");
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-ui-scale",
    "large",
  );
  await page.reload();
  await expect(page.locator(".app-shell")).toHaveCSS("--panel", "#183039");
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-ui-scale",
    "large",
  );
  await expect(drawer).toBeVisible();
  await drawer
    .locator("summary")
    .filter({ hasText: "Color and scale" })
    .click();
  await drawer.getByRole("button", { name: /^Rose/ }).click();
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-theme",
    "rose",
  );
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await drawer
      .getByRole("button", { name: "Close settings", exact: true })
      .click();
    await page.getByRole("button", { name: "Open settings" }).click();
    await expect(drawer).toBeVisible();
    const header = await page.locator(".conversation-head").boundingBox();
    const banner = await page.locator(".app-feedback").boundingBox();
    const main = await page.locator(".communications-page").boundingBox();
    expect(main!.x).toBe(0);
    expect(main!.width).toBe(width);
    expect(banner!.y + banner!.height).toBeLessThanOrEqual(header!.y + 1);
  }
  await drawer
    .locator("summary")
    .filter({ hasText: "Color and scale" })
    .click();
  await page.screenshot({ path: test.info().outputPath("settings.png") });
  expect(errors).toEqual([]);
});

test("real app opens panels while loading and reports a stalled service", async ({
  page,
}) => {
  await page.clock.install();
  await page.route("**/api/**", () => {});
  await page.goto("/app.html");
  await expect(
    page.getByText("Loading conversation…", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open contacts" }).click();
  await expect(page.locator("#contacts-sidebar")).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.locator("#settings-sidebar")).toBeVisible();
  await page.clock.fastForward(15_001);
  await expect(
    page.getByText("Loading conversation…", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Conversation unavailable", { exact: true }),
  ).toBeVisible();
});
