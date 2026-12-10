import { expect, test, type Page } from "@playwright/test";

test("inspector returns a photo correction and technician completes the reinspection loop", async ({ page, browser }, info) => {
  test.skip(!process.env.COMPOSE_PROJECT_NAME?.startsWith("makereadyos-e2e-"), "Disposable demo environment required");
  test.setTimeout(180000);
  const unit = info.project.name === "user-mobile" ? "DG-105" : "DG-110";
  const navigate = async (target: Page, tab: string) => {
    if (await target.getByTestId("mobile-views-toggle").isVisible()) await target.getByTestId("mobile-views-toggle").click();
    await target.getByTestId(`tab-${tab}`).click();
  };
  const login = async (target: Page, email: string, password: string) => {
    target.setDefaultTimeout(15000);
    await target.goto(info.project.use.baseURL!);
    await target.getByTestId("login-email").fill(email);
    await target.getByTestId("login-password").fill(password);
    await target.getByRole("button", { name: /sign in/i }).click();
    await expect(target.getByTestId("property-filter")).toBeVisible();
  };
  const tech = await browser.newPage({ ...info.project.use, baseURL: info.project.use.baseURL });
  const inspector = await browser.newPage({ ...info.project.use, baseURL: info.project.use.baseURL });
  try {
    await test.step("Manager configures the inspector and assigns the unit", async () => {
      await login(page, process.env.ADMIN_EMAIL!, process.env.ADMIN_PASSWORD!);
      await navigate(page, "automations");
      const guide = page.getByTestId("final-walk-guide");
      await guide.getByLabel("Final walks for").selectOption({ label: "DG / Demo Gardens" });
      await expect(guide.getByLabel("Add inspector")).toBeVisible();
      if (await guide.getByRole("button", { name: "Remove inspector 1", exact: true }).count() === 0) {
        await guide.getByLabel("Add inspector").selectOption({ label: "Demo Leasing / LEASING" });
      }
      await guide.getByRole("button", { name: "Save and assign final walks", exact: true }).click();
      await expect(guide).toContainText("Inspector order saved.");
      await navigate(page, "table");
      await page.getByRole("button", { name: `Open details for ${unit}`, exact: true }).click();
      await page.getByRole("button", { name: "All details", exact: true }).click();
      for (const [field, value] of [["assignedTech", "Demo Tech"], ["paintStatus", "DONE"], ["cleaningStatus", "DONE"]]) {
        const input = page.getByTestId(`drawer-field-${field}`);
        await input.selectOption(value);
        await expect(input).toBeEnabled();
      }
    });
    await login(tech, process.env.DEMO_TECH_EMAIL!, process.env.DEMO_TECH_PASSWORD!);
    const card = tech.locator('[data-testid^="my-work-item-"]').filter({ hasText: unit });
    const preparation = tech.getByTestId("resident-codes-panel");
    await test.step("Technician records preparation and finishes repairs", async () => {
      await card.getByRole("button", { name: "Open work item", exact: true }).click();
      await expect(preparation.locator('[data-testid^="tech-check-"]')).toHaveCount(8);
      for (const check of await preparation.locator('[data-testid^="tech-check-"]').all()) await check.selectOption("CHECKED");
      for (const label of ["Home keys made", "Mailbox key count", "Access fobs prepared", "Garage remotes prepared"]) await preparation.getByLabel(label, { exact: true }).fill("0");
      await expect(preparation).toContainText("Saved automatically.");
      await tech.getByTestId("item-drawer-close").click();
      await card.getByLabel(`Repair status ${unit}`, { exact: true }).selectOption("DONE");
      await expect(card).toContainText("Pending final walk");
    });
    const report = inspector.getByTestId("final-report-editor");
    const inspectionCard = inspector.locator('[data-testid^="my-work-item-"]').filter({ hasText: unit });
    await test.step("Inspector sends a photo and repair instructions", async () => {
      await login(inspector, process.env.DEMO_LEASING_EMAIL!, process.env.DEMO_LEASING_PASSWORD!);
      await navigate(inspector, "my-work");
      await inspectionCard.getByRole("button", { name: "Inspect or hand off", exact: true }).click();
      await inspector.getByRole("button", { name: "Inspection details / report", exact: true }).click();
      await expect(report.getByTestId("final-report-date")).not.toHaveValue("");
      await expect(report.getByTestId("final-report-mark-occupied")).toBeDisabled();
      await expect(report.getByTestId("final-report-override")).toHaveCount(0);
      const followUp = report.getByRole("textbox", { name: "Internal follow-up for technician", exact: true });
      await followUp.fill("Replace damaged cabinet face from stock; see photo.");
      const mailboxInput = report.getByTestId("report-mailbox");
      const addMailbox = report.getByRole("button", { name: "Add unit mailbox number", exact: true });
      await expect(mailboxInput).toHaveValue("");
      await expect(addMailbox).toBeDisabled();
      await mailboxInput.fill(" 007-A ");
      const assignmentResponse = inspector.waitForResponse(response => response.url().endsWith("/mailbox") && response.request().method() === "POST");
      await addMailbox.click();
      const assignment = await assignmentResponse;
      expect(assignment.status()).toBe(200);
      await expect(mailboxInput).toHaveValue("007-A");
      await expect(mailboxInput).not.toBeEditable();
      await expect(addMailbox).toHaveCount(0);
      await expect(followUp).toHaveValue("Replace damaged cabinet face from stock; see photo.");
      const headers = { "x-csrf-token": (await assignment.request().allHeaders())["x-csrf-token"] };
      expect((await inspector.request.post(assignment.url(), { headers, data: { mailboxNumber: "REPLACE" } })).status()).toBe(409);
      const reopened = await inspector.request.get(assignment.url().replace(/\/items\/([^/]+)\/mailbox$/, "?itemId=$1"));
      expect(await reopened.json()).toMatchObject({ item: { directoryMailbox: "007-A", canAddUnitMailbox: false }, draft: { value: { mailbox: "007-A", mailboxSource: "DIRECTORY" } } });
      const photos = Array.from({ length: 51 }, (_, index) => ({ name: `cabinet-${index}.png`, mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WQAAAAASUVORK5CYII=", "base64") }));
      const upload = report.getByLabel("Add follow-up photos (up to 50)", { exact: true });
      await upload.setInputFiles(photos);
      await expect(report).toContainText("Attach no more than 50 follow-up photos.");
      await upload.setInputFiles(photos.slice(0, 50));
      await expect(report.getByTestId("follow-up-photos").getByRole("img")).toHaveCount(50, { timeout: 60000 });
      await expect(upload).toBeDisabled();
      await report.getByRole("button", { name: "Save and send corrections to technician", exact: true }).click();
      await expect(report).toBeHidden();
      await inspector.getByTestId("item-drawer-close").click();
      await expect(inspector.getByTestId("item-drawer")).toBeHidden();
    });
    await test.step("Technician reviews the photo and resolves the separate follow-up", async () => {
      await tech.reload();
      await expect(tech.getByTestId("my-work-group-follow-ups").filter({ hasText: unit })).toBeVisible();
      await card.getByRole("button", { name: "Open corrections", exact: true }).click();
      await tech.getByRole("button", { name: "Review corrections", exact: true }).click();
      await expect(preparation).toContainText("Replace damaged cabinet face from stock");
      await expect(preparation.getByTestId("follow-up-photos").getByRole("img")).toHaveCount(50);
      await preparation.getByRole("button", { name: "Enlarge photo 1", exact: true }).click();
      const photo = tech.getByRole("dialog", { name: "Follow-up photo", exact: true });
      await expect(photo.getByRole("img")).toBeVisible();
      await expect(photo.getByRole("img")).toHaveJSProperty("naturalWidth", 1);
      await info.attach("technician-photo", { body: await tech.screenshot(), contentType: "image/png" });
      await photo.getByRole("button", { name: "Close dialog", exact: true }).click();
      await preparation.getByLabel("Technician resolution", { exact: true }).fill("Damaged face replaced from shop stock.");
      await expect(preparation).toContainText("Saved automatically.");
      await tech.getByTestId("item-drawer-close").click();
      await card.getByLabel(`Repair status ${unit}`, { exact: true }).selectOption("DONE");
    });
    await test.step("Inspector rechecks, marks ready, and downloads the resident PDF", async () => {
      await inspector.reload();
      await inspectionCard.getByRole("button", { name: "Inspect or hand off", exact: true }).click();
      await inspector.getByRole("button", { name: "Inspection details / report", exact: true }).click();
      await expect(report).toContainText("Damaged face replaced from shop stock.");
      await expect(report.getByTestId("report-mailbox")).toHaveValue("007-A");
      for (const check of await report.locator('[data-testid^="final-report-result-"]').all()) await check.selectOption("CHECKED");
      await report.getByLabel("I counted and confirmed the home/mailbox keys, fobs and remotes for handoff", { exact: true }).check();
      await report.getByRole("button", { name: "Save inspection draft", exact: true }).click();
      await report.getByTestId("final-report-mark-ready").click();
      const crmReminder = inspector.getByTestId("external-ready-reminder");
      await expect(crmReminder).toContainText(unit);
      await expect(crmReminder).toContainText("RealPage");
      await expect(tech.getByTestId("external-ready-reminder")).toHaveCount(0);
      await crmReminder.getByRole("button", { name: "Got it", exact: true }).click();
      await expect(report.getByTestId("final-report-completion")).toContainText("Unit marked ready");
      const download = inspector.waitForEvent("download");
      await report.getByRole("button", { name: "Download resident PDF", exact: true }).click();
      expect(await (await download).failure()).toBeNull();
      await expect(report.getByTestId("final-report-mark-occupied")).toBeEnabled();
      await expect(report.getByTestId("final-report-completion")).toContainText("Unit marked ready");
      await info.attach("inspection-ready", { body: await inspector.screenshot(), contentType: "image/png" });
    });
    await test.step("Leasing confirms actual move-in separately from printing", async () => {
      const markOccupied = report.getByTestId("final-report-mark-occupied");
      inspector.once("dialog", dialog => dialog.dismiss());
      await markOccupied.click();
      await expect(markOccupied).toBeEnabled();
      await inspector.context().setOffline(true);
      try {
        inspector.once("dialog", dialog => dialog.accept());
        await markOccupied.click();
        await expect(report.getByRole("alert").first()).toBeVisible();
        await expect(markOccupied).toBeEnabled();
      } finally { await inspector.context().setOffline(false); }
      inspector.once("dialog", dialog => dialog.accept());
      await markOccupied.click();
      await expect(report.getByTestId("final-report-occupied-result")).toContainText("The completed turn is archived");
      await page.reload();
      await page.getByTestId("item-drawer-close").click();
      await navigate(page, "table");
      await page.getByTestId("top-archive-mode").selectOption("archived");
      await page.getByRole("textbox", { name: "Search board items", exact: true }).fill(unit);
      await page.getByRole("button", { name: `Open details for ${unit}`, exact: true }).click();
      await page.getByTestId("drawer-pane-all").click();
      await expect(page.getByTestId("drawer-field-vacancyStatus")).toHaveValue("OCCUPIED");
      await page.getByTestId("item-drawer-close").click();
      await page.getByTestId("top-archive-mode").selectOption("occupied");
      await expect(page.getByText(unit, { exact: true }).locator("visible=true").first()).toBeVisible();
    });
    await test.step("Manager undoes the mistaken move-in without losing the saved inspection", async () => {
      await page.getByTestId("top-archive-mode").selectOption("archived");
      await page.getByRole("textbox", { name: "Search board items", exact: true }).fill(unit);
      const archived = await (await page.request.get(`/api/make-ready-items?archiveState=archived&q=${unit}`)).json();
      const original = archived.find((item: { unitNumber: string }) => item.unitNumber === unit);
      expect(original).toBeTruthy();
      const reportUrl = `/api/final-walk-reports/${original.propertyId}?itemId=${original.id}`;
      const previousReport = (await (await page.request.get(reportUrl)).json()).draft;
      expect(previousReport.version).toBeGreaterThan(0);

      await page.getByRole("button", { name: `Open details for ${unit}`, exact: true }).click();
      await page.getByTestId("undo-move-in").click();
      const dialog = page.getByTestId("undo-move-in-dialog");
      const availability = dialog.getByLabel("Correct availability");
      await expect(availability.locator("option")).toHaveCount(5);
      await expect(availability.locator('option[value="VACANT LEASED READY"]')).toHaveText("Vacant Leased Ready");
      await expect(availability.locator('option[value="VACANT NOT LEASED READY"]')).toHaveText("Vacant Not Leased Ready");
      await availability.selectOption("VACANT LEASED NOT READY");
      await expect(dialog.getByTestId("undo-move-in-submit")).toBeDisabled();
      await dialog.getByRole("checkbox", { name: "I confirm this unit is vacant." }).check();
      await dialog.getByTestId("undo-move-in-submit").click();
      await expect(dialog).toBeHidden();
      await expect(page.getByText("Move-in undone.", { exact: false })).toBeVisible();
      const preparation = page.getByTestId("resident-codes-panel");
      const check = preparation.locator('[data-testid^="tech-check-"]').first();
      await expect(check).toBeEnabled();

      const restored = await (await page.request.get(`/api/make-ready-items/${original.id}`)).json();
      expect(restored).toMatchObject({ id: original.id, isArchived: false, completionStatus: "NO", vacancyStatus: "VACANT LEASED NOT READY", unit: { occupancyStatus: "VACANT LEASED NOT READY", currentResidentName: null } });
      expect((await (await page.request.get(reportUrl)).json()).draft).toEqual(previousReport);

      await page.getByTestId("correct-restored-availability").click();
      await availability.selectOption("VACANT LEASED READY");
      await dialog.getByRole("checkbox", { name: "I confirm this unit is vacant." }).check();
      await dialog.getByTestId("undo-move-in-submit").click();
      await expect(page.getByText("Availability corrected.", { exact: false })).toBeVisible();
      const ready = await (await page.request.get(`/api/make-ready-items/${original.id}`)).json();
      expect(ready).toMatchObject({ id: original.id, completionStatus: "NO", vacancyStatus: "VACANT LEASED READY", unit: { occupancyStatus: "VACANT LEASED READY" } });
      const savedReadyReport = await (await page.request.get(reportUrl)).json();
      expect(savedReadyReport.item.unitReady).toBe(true);
      expect(savedReadyReport.draft).toEqual(previousReport);

      await check.selectOption("NOT_CHECKED");
      await expect(preparation).toContainText("Saved automatically.");
      await page.getByTestId("completed-unit-report").click();
      const correctedReport = page.getByTestId("final-report-editor");
      const rejectedPdf = page.waitForResponse(response => response.url().endsWith("/resident-pdf") && response.request().method() === "POST");
      await correctedReport.getByTestId("final-report-resident-pdf").click();
      expect((await rejectedPdf).status()).toBe(409);
      await expect(correctedReport.getByRole("alert").first()).toContainText("Technician preparation");
      await correctedReport.getByRole("button", { name: "Close dialog", exact: true }).click();
      await check.selectOption("NA");
      await check.locator("xpath=../..").getByRole("textbox", { name: "Exception / detail" }).fill("Rechecked after correcting the move-in.");
      await expect(preparation).toContainText("Saved automatically.");

      await page.getByTestId("completed-unit-report").click();
      await correctedReport.getByLabel("I counted and confirmed the home/mailbox keys, fobs and remotes for handoff", { exact: true }).check();
      await correctedReport.getByRole("button", { name: "Save inspection draft", exact: true }).click();
      await expect(correctedReport.getByRole("button", { name: "Save inspection draft", exact: true })).toBeDisabled();
      const download = page.waitForEvent("download");
      await correctedReport.getByTestId("final-report-resident-pdf").click();
      expect(await (await download).failure()).toBeNull();
    });
  } finally { await tech.close(); await inspector.close(); }
});
