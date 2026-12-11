import { expect, test } from "@playwright/test";

test("status sharing supports selected contacts and hides expired posts", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 740 });
  let audience: string[] | null | undefined;
  let media: { mimeType: string; data: string; expiresAt: number } | null =
    null;
  await page.route("**/api/client/status", async (route) => {
    if (route.request().method() === "POST") {
      const post = route.request().postDataJSON() as {
        audience: string[] | null;
        mimeType: string;
        data: string;
      };
      audience = post.audience;
      media = {
        mimeType: post.mimeType,
        data: post.data,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      };
    }
    await route.fulfill({ json: { expiresAt: media?.expiresAt ?? null } });
  });
  await page.route("**/api/client/contacts/rel_visual_peer/status", (route) =>
    route.fulfill({ json: { status: media } }),
  );
  await page.goto("/visual/ui-preview.html");
  await page.getByRole("button", { name: "Open contacts" }).click();
  await page.getByRole("button", { name: "My status" }).click();
  const status = page.getByRole("dialog", { name: "My status" });
  await status.getByLabel("Share with").selectOption("selected");
  await status.getByRole("checkbox", { name: "River", exact: true }).check();
  await status
    .getByLabel("Photo or video")
    .setInputFiles("src-tauri/icons/64x64.png");
  await status.getByRole("button", { name: "Share status" }).click();
  await expect(
    status.getByRole("button", { name: "Remove current status" }),
  ).toBeVisible();
  expect(audience).toEqual(["rel_visual_peer"]);
  await page.keyboard.press("Escape");
  await expect(status).toBeHidden();

  const openContact = page
    .getByRole("dialog", { name: "Contacts" })
    .getByRole("button", { name: "View status and details for River" });
  await openContact.click();
  const details = page.getByRole("dialog", { name: "River" });
  await expect(
    details.getByText("Verified contact", { exact: true }),
  ).toBeVisible();
  await expect(details.getByRole("img")).toHaveJSProperty("naturalWidth", 64);
  await details.getByRole("button", { name: "Close status" }).click();
  media = { ...media!, expiresAt: 1 };
  await openContact.click();
  await expect(details.getByText("No status shared with you.")).toBeVisible();
});
