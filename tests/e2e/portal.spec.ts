import {expect, test} from "@playwright/test";

test.describe("mock portal", () => {
  test("can start a stopped Hub again after stopping it", async ({page}) => {
    await page.goto("/");
    const start = page.getByRole("button", {name: /Start Hub/});
    const stop = page.getByRole("button", {name: "Stop Hub"});
    await expect(start).toBeEnabled();
    await start.click();
    const starting = page.getByRole("button", {name: "Starting…"});
    await expect(starting).toBeDisabled();
    await expect(starting).toHaveAttribute("aria-busy", "true");
    await expect(start).toBeDisabled();
    await expect(stop).toBeEnabled();
    page.on("dialog", (dialog) => dialog.accept());
    await stop.click();
    await expect(start).toBeEnabled();
    await start.click();
    await expect(stop).toBeEnabled();
    await expect(start).toBeDisabled();
  });

  test("renders the owner dashboard and workspace navigation", async ({page}) => {
    await page.goto("/");

    await expect(page.locator(".environment-pill")).toHaveText("LOCAL MOCK");
    await expect(page.locator("h2", {hasText: "Primary Keel Hub"})).toBeVisible();
    await expect(page.getByRole("button", {name: /Start Hub/})).toBeVisible();
    await page.getByRole("button", {name: /Start Hub/}).click();
    await expect(page.getByRole("button", {name: "Copy Hub address"})).toBeVisible();

    await page.getByRole("button", {name: "Members"}).click();
    await expect(page.getByRole("heading", {name: "Workspace members"})).toBeVisible();
    await expect(page.getByText("Demo owner")).toBeVisible();
    await expect(page.getByLabel("Email address")).toBeVisible();

    await page.getByRole("button", {name: "Settings"}).click();
    await expect(page.getByRole("heading", {name: "Workspace settings"})).toBeVisible();
    await expect(page.getByText("Conservative defaults")).toBeVisible();
    await expect(page.getByRole("heading", {name: "Recent activity"})).toBeVisible();
    await expect(page.getByText("Start")).toBeVisible();
  });

  test("keeps the primary controls keyboard reachable on a narrow viewport", async ({page}) => {
    await page.setViewportSize({width: 390, height: 844});
    await page.goto("/");
    await page.getByTitle("Refresh status").focus();
    await expect(page.getByTitle("Refresh status")).toBeFocused();
    await expect(page.getByRole("navigation", {name: "Workspace navigation"})).toBeVisible();
  });

  test("can provision and lifecycle a mock worker machine", async ({page}) => {
    await page.goto("/");
    await page.getByRole("button", {name: "Add machine"}).click();
    await expect(page.getByRole("dialog", {name: "Provision a Keel worker"})).toBeVisible();
    await page.getByLabel("Machine name").fill("Browser worker");
    await page.getByLabel(/Medium/).check();
    await page.getByRole("button", {name: /Provision machine/}).click();
    await expect(page.getByText("Browser worker", {exact: true})).toBeVisible();
    await page.getByRole("button", {name: "Start"}).last().click();
    await expect(page.getByRole("button", {name: "Stop"}).last()).toBeVisible();
  });
});
