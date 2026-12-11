import { expect, test } from "@playwright/test";

test("Android startup opens a profile only after a choice and can recover with a temporary session", async ({
  page,
}) => {
  await page.route("http://tauri.localhost/**", async (route) => {
    const requested = new URL(route.request().url());
    const response = await route.fetch({
      url: new URL(
        `${requested.pathname}${requested.search}`,
        "http://127.0.0.1:4174",
      ).href,
    });
    await route.fulfill({ response });
  });
  await page.addInitScript(() => {
    let phase = "idle";
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: (command: string, args: { mode?: string }) => {
          if (command === "platform_info") {
            return Promise.resolve({
              backendPhase: phase,
              savedSessionAvailable: true,
              legacyProfileAvailable: true,
              backendError:
                phase === "failed"
                  ? "The saved session could not be opened."
                  : null,
            });
          }
          if (command !== "start_session")
            return Promise.reject(new Error("Unexpected startup command"));
          phase = args.mode === "temporary" ? "starting" : "failed";
          return Promise.resolve();
        },
      },
    });
  });
  await page.goto("http://tauri.localhost/");
  await expect(page.locator(".boot img")).toHaveCount(0);
  await expect(
    page.getByText("Choose how to start this session."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open previous profile" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Restore saved session" }).click();
  await expect(
    page.getByText("The saved session could not be opened."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Start temporary session" }).click();
  await expect(page.getByText("Starting the app…")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open previous profile" }),
  ).toBeHidden();
});

test("first-run form stays usable when the viewport is short", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 250 });
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }),
  );
  await page.route("**/api/client/settings", (route) =>
    route.fulfill({
      json: {
        settings: {
          identityConfigured: false,
          displayName: "",
          peer: {
            label: "Not paired",
            relationshipId: "",
            pairingId: "",
            verified: false,
          },
          storage: { mode: "", gpgRecipient: "" },
          contacts: [],
        },
      },
    }),
  );
  await page.goto("/app.html");
  const dialog = page.getByRole("dialog", { name: "Set your display name" });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("textbox", { name: "Your name" }).fill("Casey");
  const continueButton = dialog.getByRole("button", { name: "Continue" });
  await continueButton.scrollIntoViewIfNeeded();
  await expect(continueButton).toBeInViewport({ ratio: 1 });
  await expect(continueButton).toBeEnabled();
});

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
  const shell = page.locator(".app-shell");
  await expect(shell).toHaveAttribute("data-theme", "rose");
  await expect
    .poll(() =>
      shell
        .locator(".conversation-head")
        .evaluate((header) => header.getBoundingClientRect().top),
    )
    .toBeCloseTo(0, 0);
  await expect(shell).toHaveAttribute("data-accent", "purple");
  await expect(page).toHaveTitle("Messages");
  await expect(page.locator('link[rel="icon"]')).toHaveCount(0);
  await expect(shell.locator(".conversation-head img")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Open settings" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.locator("#settings-sidebar")).toBeVisible();
  const about = page.locator("#settings-sidebar summary").filter({
    hasText: "About",
  });
  await expect(page.getByText("Secure Comms", { exact: true })).toBeHidden();
  await about.click();
  await expect(page.getByText("Secure Comms", { exact: true })).toBeVisible();
  await expect(page.locator(".about-brand img")).toHaveJSProperty(
    "naturalWidth",
    64,
  );
  await about.click();
  await page
    .locator("#settings-sidebar summary")
    .filter({ hasText: "Appearance" })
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
  let displayName = "Local user";
  const groups: { groupId: string; name: string; channels: string[] }[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
    });
  });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/client/groups") {
      if (route.request().method() === "POST") {
        const { name } = route.request().postDataJSON() as { name: string };
        const group = { groupId: "group-1", name, channels: ["General"] };
        groups.push(group);
        return route.fulfill({ json: group });
      }
      return route.fulfill({ json: groups });
    }
    if (path === "/api/client/identity") {
      const request = route.request().postDataJSON() as { displayName: string };
      if (request.displayName === "Unavailable name") {
        return route.fulfill({
          status: 422,
          json: { error: "Could not save this name." },
        });
      }
      displayName = request.displayName;
    }
    const responses: Record<string, unknown> = {
      "/api/client/settings": {
        settings: {
          displayName,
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
      "/api/client/qr-code": { span: 29, path: "M4 4h1v1h-1z" },
      "/api/client/qr-scan": {
        text: "securecomms://connect?profile=peer",
      },
    };
    if (path === "/api/client/identity") {
      return route.fulfill({ json: responses["/api/client/settings"] });
    }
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
  await drawer.locator("summary").filter({ hasText: "Profile" }).click();
  const name = drawer.getByRole("textbox", { name: "Display name" });
  const profile = drawer.locator(".settings-tone-profile");
  const saveName = drawer.getByRole("button", { name: "Save name" });
  const important = page.getByRole("alert", { name: "App notification" });
  await name.fill("Renamed test user");
  await saveName.click();
  await expect(profile.getByRole("status")).toHaveText("Saved");
  await expect(important).toHaveCount(0);
  await expect(page.locator(".minor-notice")).toBeEmpty();

  await name.fill("Unavailable name");
  await saveName.click();
  await expect(important).toBeVisible();
  await expect(profile.getByRole("status")).toBeEmpty();
  await drawer.locator("summary").filter({ hasText: "Diagnostics" }).click();
  await drawer.getByRole("button", { name: "Copy logs" }).click();
  await expect(page.locator(".minor-notice")).toHaveText("Logs copied.");
  await expect(important).toBeVisible();
  await important.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(important).toHaveCount(0);
  await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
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
  await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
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
  await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
  await page.screenshot({ path: test.info().outputPath("settings.png") });
  await drawer.getByRole("button", { name: "Close settings" }).click();
  await page.setViewportSize({ width: 320, height: 360 });
  await page.getByRole("button", { name: "Open settings" }).click();
  const size = drawer.getByRole("slider", { name: "Interface size" });
  if (!(await size.isVisible())) {
    await drawer.locator("summary").filter({ hasText: "Appearance" }).click();
  }
  await size.press("End");
  await expect(page.locator(".app-shell")).toHaveAttribute(
    "data-ui-scale",
    "maximum",
  );
  for (const control of [
    size,
    drawer.getByRole("button", { name: "High contrast" }),
    drawer.getByLabel("Base color", { exact: true }),
    drawer.getByLabel("Accent color", { exact: true }),
  ]) {
    await control.scrollIntoViewIfNeeded();
    const box = await control.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(321);
  }
  await drawer.getByRole("button", { name: "Close settings" }).click();
  await page.getByRole("button", { name: "Open contacts" }).click();
  await page
    .locator("#contacts-sidebar")
    .getByRole("button", { name: "Add contact" })
    .click();
  const pairing = page.getByRole("dialog", { name: "Exchange secure links" });
  const copyLink = pairing.getByRole("button", { name: "Copy link" });
  const showQr = pairing.getByRole("button", { name: "Show QR" });
  for (const action of [copyLink, showQr]) {
    const box = await action.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(box!.width).toBe(44);
    expect(box!.height).toBe(44);
  }
  await showQr.click();
  const preview = pairing.locator(".qr-share-panel");
  const expandQr = preview.getByRole("button", { name: "Expand QR code" });
  const inlineCode = await preview.getByRole("img").boundingBox();
  const expandTarget = await expandQr.boundingBox();
  expect(expandTarget!.y).toBeGreaterThanOrEqual(
    inlineCode!.y + inlineCode!.height,
  );
  expect(expandTarget!.width).toBe(44);
  expect(expandTarget!.height).toBe(44);
  await expandQr.click();
  const viewer = page.getByRole("dialog", { name: "Pairing QR code" });
  const closeQr = viewer.getByRole("button", { name: "Close", exact: true });
  await expect(closeQr).toBeFocused();
  for (const viewport of [
    { width: 320, height: 560 },
    { width: 640, height: 240 },
  ]) {
    await page.setViewportSize(viewport);
    const qr = await viewer.locator("svg rect").boundingBox();
    expect(qr!.width).toBeCloseTo(qr!.height);
    expect(qr!.width).toBeGreaterThan(140);
    expect(qr!.x).toBeGreaterThanOrEqual(0);
    expect(qr!.x + qr!.width).toBeLessThanOrEqual(viewport.width);
    expect(qr!.y + qr!.height).toBeLessThanOrEqual(viewport.height);
  }
  await page.keyboard.press("Tab");
  await expect(closeQr).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(expandQr).toBeFocused();
  await page.setViewportSize({ width: 320, height: 360 });
  const qrImagePath = test.info().outputPath("pairing.png");
  await pairing
    .getByRole("img", { name: "Pairing QR code" })
    .screenshot({ path: qrImagePath });
  await pairing.getByRole("button", { name: "Hide QR" }).click();
  const scanActions = pairing.getByRole("button", {
    name: /^(Scan QR|Scan image|Paste)$/,
  });
  const boxes = await Promise.all(
    (await scanActions.all()).map((action) => action.boundingBox()),
  );
  expect(boxes).toHaveLength(3);
  for (const box of boxes) {
    expect(box!.width).toBeCloseTo(boxes[0]!.width, 0);
    expect(box!.height).toBe(boxes[0]!.height);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  }
  const pairContact = pairing.getByRole("button", { name: "Pair contact" });
  await expect(pairContact).toBeDisabled();
  await pairing.getByLabel("Contact name").fill("Casey");
  const scanResponse = page.waitForResponse("**/api/client/qr-scan");
  await pairing.locator('input[type="file"]').setInputFiles(qrImagePath);
  const frame = (await scanResponse).request().postDataJSON() as {
    width: number;
    height: number;
    pixels: string;
  };
  expect(frame).toMatchObject({
    width: expect.any(Number),
    height: expect.any(Number),
    pixels: expect.any(String),
  });
  expect(frame.width).toBeGreaterThan(100);
  expect(Math.abs(frame.width - frame.height)).toBeLessThanOrEqual(1);
  await expect(pairing.getByLabel("Contact’s pairing link")).toHaveValue(
    "securecomms://connect?profile=peer",
  );
  await expect(pairing.getByRole("status")).toHaveText("Contact link scanned.");
  await expect(pairContact).toBeEnabled();
  await pairContact.scrollIntoViewIfNeeded();
  await expect(pairContact).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(pairing).toBeHidden();

  const contacts = page.locator("#contacts-sidebar");
  if (!(await contacts.isVisible()))
    await page.getByRole("button", { name: "Open contacts" }).click();
  const groupSection = contacts
    .locator("details")
    .filter({ hasText: "Groups" });
  await groupSection.locator("summary").click();
  await groupSection.getByRole("button", { name: "Add group" }).click();
  await expect(groupSection.getByLabel("Group name")).toBeFocused();
  const createGroup = groupSection.getByRole("button", {
    name: "Create group",
  });
  await expect(createGroup).toBeDisabled();
  await groupSection.getByLabel("Group name").fill("  Weekend plans  ");
  await createGroup.click();
  const groupList = groupSection.getByRole("list", { name: "Shared groups" });
  await expect(groupList).toContainText("Weekend plans");
  await expect(groupList).toContainText("General");
  expect(groups.map((group) => group.name)).toEqual(["Weekend plans"]);
  await expect(
    contacts.getByRole("button", { name: "Add contact" }),
  ).toBeVisible();
  await page.reload();
  if (!(await contacts.isVisible()))
    await page.getByRole("button", { name: "Open contacts" }).click();
  await groupSection.locator("summary").click();
  await expect(groupList).toContainText("Weekend plans");
  expect(errors).toEqual([]);
});

test("history pressure offers a dismissible save action on a narrow screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const checkpointWrites: string[] = [];
  let endRequests = 0;
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/client/session/end") {
      expect(route.request().method()).toBe("POST");
      endRequests += 1;
      return route.fulfill({ status: 204 });
    }
    const responses: Record<string, unknown> = {
      "/api/client/settings": {
        settings: {
          displayName: "Local user",
          identityConfigured: true,
          peer: {
            label: "Contact",
            relationshipId: "contact",
            pairingId: "pair",
            verified: true,
          },
          storage: { mode: "", gpgRecipient: "" },
          contacts: [],
        },
        protocol: { file: { chunkBytes: 524288, batchChunks: 2 } },
      },
      "/api/client/messages": {
        pairingId: "pair",
        messages: [
          {
            messageId: "recent",
            direction: "received",
            fromDisplayName: "Contact",
            receivedAt: "2026-11-24T12:00:00Z",
            payload: { kind: "chat", body: "Recent message" },
          },
        ],
        history: {
          nearLimit: true,
          trimmed: true,
          oldestMessageId: "recent",
          canSaveCheckpoint: true,
        },
      },
      "/api/client/media-state": { callState: "idle" },
      "/api/files/resume": { resumes: [], outgoingResumes: [] },
      "/api/client/session/checkpoint": {
        available: true,
        replacementRevision: "",
        checkpoint: null,
      },
    };
    if (
      path === "/api/client/session/checkpoint" &&
      route.request().method() === "POST"
    )
      checkpointWrites.push(route.request().postData() || "");
    return route.fulfill({
      status: path in responses ? 200 : 503,
      contentType: "application/json",
      body: JSON.stringify(responses[path] ?? { error: "Unavailable" }),
    });
  });
  await page.goto("/app.html");
  const warning = page.getByRole("region", { name: "Conversation history" });
  await expect(
    warning.getByRole("button", { name: "Save history" }),
  ).toBeVisible();
  await expect(
    page.getByText("Earlier messages were cleared from this conversation."),
  ).toBeVisible();
  await warning.getByRole("button", { name: "Dismiss" }).click();
  await expect(warning).toHaveCount(0);
  expect(checkpointWrites).toEqual([]);
  await page.getByRole("button", { name: "Save history" }).click();
  await expect
    .poll(() => checkpointWrites)
    .toEqual([
      JSON.stringify({
        history: "active",
        pairingId: "pair",
        expectedRevision: "",
      }),
    ]);
  await page.getByRole("button", { name: "Open settings" }).click();
  await page.getByText("Saved session", { exact: true }).click();
  await page.getByRole("button", { name: "End session", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Confirm action" });
  await confirmation
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  expect(endRequests).toBe(0);
  await page.getByRole("button", { name: "End session", exact: true }).click();
  await confirmation
    .getByRole("button", { name: "Confirm", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Session ended" }),
  ).toBeVisible();
  expect(endRequests).toBe(1);
  await expect(page.getByText("Recent message")).toHaveCount(0);
});

test("selects a destination before approval and writes only the completed file", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const id = "file_consent_destination";
  await page.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async () =>
        new Promise((resolve) => {
          document.documentElement.dataset.saved = "";
          document.documentElement.dataset.picker = "open";
          window.addEventListener(
            "select-destination",
            () => {
              resolve({
                createWritable: () =>
                  Promise.resolve({
                    write: (bytes: Uint8Array) => {
                      document.documentElement.dataset.saved +=
                        new TextDecoder().decode(bytes);
                      return Promise.resolve();
                    },
                    close: () => {
                      document.documentElement.dataset.committed = "true";
                      return Promise.resolve();
                    },
                    abort: () => Promise.resolve(),
                  }),
              });
            },
            { once: true },
          );
        }),
    });
  });
  let approved = 0;
  let downloads = 0;
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/client/files/receive-decision") {
      expect(route.request().postData()).toContain(
        '"choice":"selectedDestination"',
      );
      approved += 1;
      return route.fulfill({ json: { status: "accepted" } });
    }
    if (path === `/api/files/download/${id}`) {
      expect(approved).toBe(1);
      downloads += 1;
      return route.fulfill({ body: "abc" });
    }
    const responses: Record<string, unknown> = {
      "/api/client/settings": {
        settings: {
          displayName: "Local user",
          identityConfigured: true,
          peer: {
            label: "Contact",
            pairingId: "pair",
            relationshipId: "peer",
            verified: true,
          },
          storage: { mode: "", gpgRecipient: "" },
          contacts: [],
        },
        protocol: { file: { chunkBytes: 524288, batchChunks: 2 } },
      },
      "/api/client/messages": {
        pairingId: "pair",
        messages: [
          {
            messageId: "file-offer",
            direction: "received",
            fromDisplayName: "Contact",
            receivedAt: "2026-11-24T12:00:00Z",
            payload: {
              kind: "file_offer",
              transferId: id,
              fileName: "report.txt",
              mimeType: "text/plain",
              size: 3,
              totalChunks: 1,
              contentSha256: "a".repeat(64),
              receiveConsent: approved ? "accepted" : "pending",
            },
          },
        ],
        history: {
          nearLimit: false,
          trimmed: false,
          oldestMessageId: null,
          canSaveCheckpoint: true,
        },
      },
      "/api/client/media-state": { callState: "idle" },
      "/api/files/resume": {
        resumes: approved
          ? [
              {
                transferId: id,
                fileName: "report.txt",
                mimeType: "text/plain",
                receivedChunks: 1,
                totalChunks: 1,
                complete: true,
              },
            ]
          : [],
        outgoingResumes: [],
      },
    };
    return route.fulfill({
      status: path in responses ? 200 : 503,
      json: responses[path] ?? { error: "Unavailable" },
    });
  });
  await page.goto("/app.html");
  const root = page.locator("html");
  const fileActions = page.getByRole("group", { name: "File actions" });
  const save = fileActions.getByRole("button", { name: "Save to a file…" });
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click();
  await expect(root).toHaveAttribute("data-picker", "open");
  expect(approved).toBe(0);
  expect(downloads).toBe(0);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("select-destination")),
  );
  await expect(root).toHaveAttribute("data-committed", "true");
  await expect(root).toHaveAttribute("data-saved", "abc");
  expect(downloads).toBe(1);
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
