import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "../fixtures";
import { publishStringsViaApi } from "../helpers/api";

const repo = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

test("real CLI push → batch translation → temporary review → atomic publication", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  const created = await page.request.post("/api/projects", {
    data: {
      name: `CLI workspace ${Date.now()}`,
      base_language: "vi",
      target_languages: ["en", "ja"],
      layout: "flat",
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const project = await created.json();
  const root = `/api/projects/${project.slug}`;
  const existing = [];
  for (const key of ["login.title", "login.submit"]) {
    const response = await page.request.post(`${root}/strings`, {
      data: {
        key,
        source_text: "Đăng nhập",
        translations: { en: "Log in", ja: "ログイン" },
      },
    });
    expect(response.ok()).toBeTruthy();
    existing.push(await response.json());
  }
  await publishStringsViaApi(
    page,
    project.slug,
    existing.map((item) => item.id),
  );
  const keyResponse = await page.request.post(`${root}/api-keys`, {
    data: { name: "Browser CLI test" },
  });
  expect(keyResponse.ok()).toBeTruthy();
  const apiKey = (await keyResponse.json()).key;
  const directory = mkdtempSync(path.join(os.tmpdir(), "xlocale-workspace-"));
  try {
    mkdirSync(path.join(directory, ".x-locale"));
    mkdirSync(path.join(directory, "locales"));
    writeFileSync(
      path.join(directory, ".x-locale/config.yaml"),
      JSON.stringify({
        api_url: `http://127.0.0.1:${process.env.E2E_BACKEND_PORT ?? 8001}`,
        api_key: apiKey,
        project_slug: project.slug,
        output_dir: "locales",
        layout: "flat",
        base_language: "vi",
        stage: "draft",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(directory, "locales/vi.json"),
      JSON.stringify({
        "login.title": "Đăng nhập bằng email",
        "login.submit": "Tiếp tục",
        "login.email": "Địa chỉ email",
      }),
    );
    const review = execFileSync(
      process.execPath,
      [
        "--require",
        path.join(repo, "cli-js/e2e/terminal.cjs"),
        path.join(repo, "cli-js/dist/loc.js"),
        "push",
      ],
      { cwd: directory, input: "a\nyes\n", encoding: "utf8" },
    );
    expect(review).toContain('Overwrite "login.title"');
    expect(review).toContain('Overwrite "login.submit"');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  await page.goto(`/projects/${project.slug}/activity`);
  const review = page.getByRole("link", { name: "Review this batch" }).first();
  await expect(review).toBeVisible();
  await review.click();
  await expect(page).toHaveURL(/\/batches\//);
  await expect(
    page.getByRole("heading", { name: "CLI push batch" }),
  ).toBeVisible();
  await expect(
    page.getByText("1 new · 2 updated", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Translate all", exact: true })
    .click();
  await expect(
    page.getByText("Translations are ready for review.", { exact: false }),
  ).toBeVisible();
  await expect(page.locator('[aria-current="step"]')).toContainText("Review");
  const before = await page.request.get(
    `${root}/export?stage=public&locale=en`,
  );
  expect((await before.json()).en["login.title"]).toBe("Log in");
  const english = page.getByRole("textbox", {
    name: "EN translation for login.title",
    exact: true,
  });
  const savedBefore = await page.request.get(
    `${root}/strings/${existing[0].id}`,
  );
  expect(
    (await savedBefore.json()).translations.find(
      (t: { locale: string }) => t.locale === "en",
    ).value,
  ).toBe("Log in");
  // Abandon generation through reload: nothing is saved or resumed.
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await expect(english).toHaveValue("Log in");
  await page
    .getByRole("button", { name: "Translate all", exact: true })
    .click();
  await expect(
    page.getByText("Translations are ready for review.", { exact: false }),
  ).toBeVisible();
  // Leaving uses the app dialog; cancelling keeps the temporary content.
  const generated = await english.inputValue();
  await page
    .getByRole("link", { name: "Back to Activity", exact: true })
    .first()
    .click();
  const leaveDialog = page.getByRole("alertdialog", {
    name: "Leave this workflow?",
  });
  await expect(leaveDialog).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("batch-leave-dialog.png"),
  });
  await expect(
    leaveDialog.getByRole("button", { name: "Keep reviewing" }),
  ).toBeFocused();
  await leaveDialog.getByRole("button", { name: "Keep reviewing" }).click();
  await expect(english).toHaveValue(generated);
  await page
    .getByRole("link", { name: "Back to Activity", exact: true })
    .first()
    .click();
  await leaveDialog.getByRole("button", { name: "Discard and leave" }).click();
  await expect(
    page.getByRole("heading", { name: "Activity", exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Review this batch" }).first().click();
  await expect(english).toHaveValue("Log in");
  await page
    .getByRole("button", { name: "Translate all", exact: true })
    .click();
  await expect(
    page.getByText("Translations are ready for review.", { exact: false }),
  ).toBeVisible();
  const workspaceHeader = page
    .locator("header")
    .filter({ has: page.getByRole("heading", { name: "CLI push batch" }) });
  const initialHeaderTop = (await workspaceHeader.boundingBox())!.y;
  await english.scrollIntoViewIfNeeded();
  expect(
    Math.abs((await workspaceHeader.boundingBox())!.y - initialHeaderTop),
  ).toBeLessThan(2);
  await expect(
    workspaceHeader.getByRole("group", { name: "Batch progress" }),
  ).toBeVisible();
  await english.fill("Log in with email");
  await page.keyboard.press("Tab");
  const stillSaved = await page.request.get(
    `${root}/strings/${existing[0].id}`,
  );
  expect(
    (await stillSaved.json()).translations.find(
      (t: { locale: string }) => t.locale === "en",
    ).value,
  ).toBe("Log in");
  await page
    .getByRole("heading", { name: "CLI push batch", exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("batch-review-light.png"),
    fullPage: true,
  });
  const workspaceUrl = page.url();
  const reviewedBatchId = new URL(workspaceUrl).pathname.split("/").at(-1)!;
  await page.getByRole("button", { name: "Save as draft", exact: true }).click();
  await expect(page.getByText("Batch saved as draft", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(workspaceUrl);
  const draft = await page.request.get(`${root}/strings/${existing[0].id}`);
  expect((await draft.json()).translations.find((t: { locale: string }) => t.locale === "en").value).toBe("Log in with email");
  const publicAfterDraft = await page.request.get(`${root}/export?stage=public&locale=en`);
  expect((await publicAfterDraft.json()).en["login.title"]).toBe("Log in");
  await page.reload();
  await expect(english).toHaveValue("Log in with email");
  const publish = page.getByRole("button", { name: /Publish batch/ });
  await publish.click();
  await expect(
    page.getByText("Batch published", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[aria-current="step"]')).toHaveCount(0);
  await expect(page).toHaveURL(workspaceUrl);
  await expect(english).toHaveValue("Log in with email");
  const successToast = page.getByText("Batch saved and published. Available on the next public pull or export.", { exact: true });
  await expect(successToast).toBeVisible();
  await page.getByRole("link", { name: "View in Strings", exact: true }).click({ timeout: 3000 });
  await expect(page).toHaveURL((url) =>
    url.pathname === `/projects/${project.slug}/strings` &&
    url.searchParams.get("batch_id") === reviewedBatchId &&
    url.searchParams.get("batch_kind") === "cli_push"
  );
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.goto(workspaceUrl);
  const after = await page.request.get(`${root}/export?stage=public&locale=en`);
  expect((await after.json()).en["login.title"]).toBe("Log in with email");

  // A later competing edit cannot be published using the already-rendered fingerprint.
  const row = existing.find((item) => item.key === "login.title");
  await page.request.patch(`${root}/strings/${row.id}`, {
    data: { translations: { en: "Competing edit" } },
  });
  await page.reload();
  await expect(publish).toBeEnabled();
  await page.request.patch(`${root}/strings/${row.id}`, {
    data: { translations: { en: "Newest edit" } },
  });
  await publish.click();
  await expect(
    page.getByText("The batch changed. Nothing was saved.", { exact: false }),
  ).toBeVisible();
  const unchanged = await page.request.get(
    `${root}/export?stage=public&locale=en`,
  );
  expect((await unchanged.json()).en["login.title"]).toBe("Log in with email");
  await expect(publish).toBeDisabled();
  await page.getByRole("button", { name: "Restart workflow" }).click();
  await page
    .getByRole("alertdialog", { name: "Restart this workflow?" })
    .getByRole("button", { name: "Discard and restart" })
    .click();
  await expect(english).toHaveValue("Newest edit");
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(
    page.getByText("Batch published", { exact: true }),
  ).toBeVisible();
  const republished = await page.request.get(
    `${root}/export?stage=public&locale=en`,
  );
  expect((await republished.json()).en["login.title"]).toBe("Newest edit");
  // Both appearances and a narrow screen retain usable fields and no horizontal overflow.
  await page
    .getByRole("heading", { name: "CLI push batch", exact: true })
    .scrollIntoViewIfNeeded();
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.screenshot({
    path: testInfo.outputPath("batch-review-dark.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(english).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow).toBe(false);
  await english.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("batch-review-mobile-fields.png"),
  });
  await page
    .getByRole("heading", { name: "CLI push batch", exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("batch-review-mobile.png"),
    fullPage: true,
  });
});

test("translates and publishes a CLI batch larger than 100 strings", async ({
  page,
}) => {
  await page.goto("/");
  const created = await page.request.post("/api/projects", {
    data: {
      name: `Large CLI batch ${Date.now()}`,
      base_language: "vi",
      target_languages: ["en"],
      layout: "flat",
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const project = await created.json();
  const root = `/api/projects/${project.slug}`;
  const pushed = await page.request.post(`${root}/strings/import`, {
    data: {
      strings: Object.fromEntries(
        Array.from({ length: 101 }, (_, i) => [`key${i}`, `Nguồn ${i}`]),
      ),
    },
  });
  expect(pushed.ok(), await pushed.text()).toBeTruthy();
  const { batch_id } = await pushed.json();
  await page.goto(`/projects/${project.slug}/batches/${batch_id}`);
  await expect(page.getByText("101 strings in this batch")).toBeVisible();
  await page
    .getByRole("button", { name: "Translate all", exact: true })
    .click();
  await expect(
    page.getByText("Translations are ready for review.", { exact: false }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Publish batch", exact: true })
    .click();
  await expect(
    page.getByText("Batch published", { exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(`/projects/${project.slug}/batches/${batch_id}`);
  const exported = await page.request.get(
    `${root}/export?stage=public&locale=en`,
  );
  expect(exported.ok()).toBeTruthy();
  const values = (await exported.json()).en;
  expect(Object.keys(values)).toHaveLength(101);
  expect(
    Object.values(values).every(
      (value) => typeof value === "string" && value.length > 0,
    ),
  ).toBeTruthy();
});
