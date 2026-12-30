// SPDX-License-Identifier: MPL-2.0
// Playwright scenarios for Spaces and the web UI (S3: switching Spaces, S4: a saved document,
// S5: a form on a narrow screen). kottos/conversation.mjs runs them together with S1 and S2.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FIXTURE } from "./nostreka.mjs";
import {
  approveBrowserSession, openSpace, openSpaceArea, startThreadInSpace, waitForAssistantComplete, waitForCondition, withTracedPage,
} from "./playwright.mjs";
import { writeProviderConfig } from "./remote.mjs";

const [ALFA, BIS] = FIXTURE;
const THREAD_PROMPT = "Wątek S3 w: ";
// The Space page shows a thread by its last reply. The controlled provider gives every thread the same title.
const threadReply = space => `Odpowiedź S3 dla ${space.name}`;
const NARROW = { width: 390, height: 844 };

async function runScenario({ name, screenshotName, viewport, browser, origin, data, packageDir, remote, artifactsDir, timeout = 45_000, signal }, steps) {
  signal?.throwIfAborted();
  const startedAt = Date.now();
  mkdirSync(artifactsDir, { recursive: true });
  const trace = join(artifactsDir, `${name.toLowerCase()}-trace.zip`);
  const screenshot = join(artifactsDir, screenshotName);
  const details = await withTracedPage(browser, { viewport, tracePath: trace, screenshotPath: screenshot }, async page => {
    page.setDefaultTimeout(timeout);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(`${message.text()} ${message.location().url}`); });
    await approveBrowserSession(page, { origin, data, packageDir, remote, timeout });
    const result = await steps(page, { timeout, signal }, errors);
    assert.deepEqual(errors, [], `${name}: the page reported errors.`);
    return result;
  });
  return { scenario: name, ok: true, durationMs: Date.now() - startedAt, trace, screenshot, ...details };
}

/** The visible text of the open Space without its header, which always names every Space. */
async function spaceText(page) {
  const parts = await page.locator("main.space .space-page > :not(header):visible").allInnerTexts();
  return parts.join("\n");
}

/** Fails when the text of one fixture Space names the other. One name starts with the other, so plain substrings are not enough. */
export function assertOnlySpace(text, space, phase) {
  const other = space === ALFA ? /alfa-bis/i : /alfa(?!-bis)/i;
  const leaked = text.split("\n").filter(line => other.test(line));
  assert.deepEqual(leaked, [], `S3 (${phase}): ${space.name} shows data of another Space.`);
}

async function checkArea(page, space, area, expected, { timeout, signal, phase }) {
  await waitForCondition(`${expected.join(", ")} in ${area} of ${space.name}`, async () => {
    const lines = (await spaceText(page)).split("\n");
    return expected.every(text => lines.includes(text));
  }, timeout, signal);
  assertOnlySpace(await spaceText(page), space, `${phase}, ${area}`);
}

async function openDocument(page, space) {
  await openSpaceArea(page, "Files");
  await page.locator(".file-list").getByText(space.document, { exact: true }).click();
  await page.locator(".file-pane").getByText(space.text).waitFor();
  await page.locator(".file-pane").getByRole("button", { name: "Open full page to edit", exact: true }).click();
  await page.locator(".document-heading").waitFor();
  await page.locator(".file-preview .markdown p").first().waitFor();
}

const documentParagraphs = page => page.locator(".file-preview .markdown p").allInnerTexts();

/** S3: similarly named Spaces keep their threads, tasks, files and documents apart, also when switched quickly. */
export async function runScenarioS3(options) {
  // The first matching rule wins, so the longer name comes first.
  const rules = [BIS, ALFA].map(space => ({ match: THREAD_PROMPT + space.name, mode: "stream", text: threadReply(space), chunks: 2, delayMs: 10 }));
  await writeProviderConfig(options, { rules });
  return runScenario({ ...options, name: "S3", screenshotName: "s3-after-switch.png" }, async (page, wait, errors) => {
    for (const space of [ALFA, BIS]) {
      await startThreadInSpace(page, space.name, THREAD_PROMPT + space.name, wait);
      await waitForAssistantComplete(page, { assistantIndex: 0, expectedText: threadReply(space), ...wait });
    }
    // The page can ask for a new thread before the host lists it. It gets a 404 and tries again.
    errors.splice(0, errors.length, ...errors.filter(error => !/\b404\b.*\/api\/open$/.test(error)));
    const visit = async (space, phase) => {
      await openSpace(page, space.name, wait);
      await openSpaceArea(page, "Home");
      await checkArea(page, space, "Home", [threadReply(space), space.document, space.project], { ...wait, phase });
      await openSpaceArea(page, "Tasks");
      await checkArea(page, space, "Tasks", [space.task], { ...wait, phase });
      await openSpaceArea(page, "Files");
      await checkArea(page, space, "Files", [space.document, space.project], { ...wait, phase });
      await openDocument(page, space);
      // S4 may have added paragraphs to the document of an instance that is used again.
      assert.equal((await documentParagraphs(page))[0], space.text, `S3 (${phase}): ${space.document} of ${space.name} has the wrong content.`);
    };
    await visit(ALFA, "first visit");
    await visit(BIS, "after switching");
    await visit(ALFA, "after returning");

    // Switch again before the sections of the previous Space have loaded.
    await openSpace(page, ALFA.name, wait);
    await openSpaceArea(page, "Tasks");
    for (const space of [BIS, ALFA, BIS, ALFA])
      await page.locator(".space-switch").getByRole("button", { name: space.name, exact: true }).click();
    await checkArea(page, ALFA, "Tasks", [ALFA.task], { ...wait, phase: "after quick switching" });
    // A late answer for the other Space must not appear either.
    await delay(1000, undefined, { signal: wait.signal });
    assertOnlySpace(await spaceText(page), ALFA, "after quick switching and a pause");
    return { spaces: [ALFA.name, BIS.name] };
  });
}

/** S4: an edited document keeps its text after a reload and leaves its namesake in the other Space alone. */
export function runScenarioS4(options) {
  return runScenario({ ...options, name: "S4", screenshotName: "s4-after-reload.png" }, async (page, wait) => {
    const added = `Zmiana S4-${Date.now()}`;
    await openSpace(page, BIS.name, wait);
    await openDocument(page, BIS);
    const untouched = await documentParagraphs(page);

    await openSpace(page, ALFA.name, wait);
    await openDocument(page, ALFA);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(`\n\n${added}`);
    await page.locator(".draft-bar").waitFor();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.locator(".draft-bar").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Save", exact: true, disabled: true }).waitFor();

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#desk").waitFor();
    await openSpace(page, BIS.name, wait);
    await openDocument(page, BIS);
    assert.deepEqual(await documentParagraphs(page), untouched, `S4 (after reload): the edit changed ${BIS.document} of ${BIS.name}.`);
    await openSpace(page, ALFA.name, wait);
    await openDocument(page, ALFA);
    const saved = await documentParagraphs(page);
    assert.equal(saved[0], ALFA.text, "S4 (after reload): the original text is gone.");
    assert.equal(saved.at(-1), added, `S4 (after reload): the saved edit is missing. Saw: ${JSON.stringify(saved)}`);
    return { added };
  });
}

/** Fails unless the element is fully on the screen, nothing covers it and the page does not scroll sideways. */
async function assertReachable(page, locator, what) {
  await locator.waitFor();
  const found = await locator.evaluate(element => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    const wide = [document.documentElement, element.closest("dialog")].filter(node => node && node.scrollWidth > node.clientWidth);
    return { left, top, right, bottom, screen: [innerWidth, innerHeight], covered: !element.contains(hit),
      sideways: wide.map(node => node.localName) };
  });
  const [width, height] = found.screen;
  assert.ok(found.left >= 0 && found.top >= 0 && found.right <= width && found.bottom <= height,
    `S5: ${what} is outside the ${width}×${height} screen. Saw: ${JSON.stringify(found)}`);
  assert.equal(found.covered, false, `S5: something covers ${what}.`);
  assert.deepEqual(found.sideways, [], `S5: the page scrolls sideways at ${what}.`);
}

/** S5: at 390×844 the new task form fits the screen, its button works and the task stays after a reload. */
export function runScenarioS5(options) {
  return runScenario({ ...options, name: "S5", screenshotName: "s5-after-reload.png", viewport: NARROW }, async (page, wait) => {
    const title = `Zadanie z wąskiego ekranu S5-${Date.now()}`;
    await openSpace(page, ALFA.name, wait);
    await openSpaceArea(page, "Tasks");
    const create = page.getByRole("button", { name: "New task", exact: true });
    await assertReachable(page, create, "New task");
    await create.click();

    const form = page.getByRole("dialog", { name: "New task", exact: true });
    await form.getByLabel("Title").fill(title);
    await form.getByLabel("Description").fill("Opis z wąskiego ekranu.");
    const submit = form.getByRole("button", { name: "Create task", exact: true });
    await assertReachable(page, submit, "Create task");
    await page.screenshot({ path: join(options.artifactsDir, "s5-form.png") });
    await submit.click();
    await form.waitFor({ state: "hidden" });

    // The new task opens on top of the list.
    const details = page.getByRole("dialog", { name: title, exact: true });
    await details.getByRole("button", { name: "Close", exact: true }).click();
    await details.waitFor({ state: "hidden" });
    await checkListed();

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#desk").waitFor();
    await openSpace(page, ALFA.name, wait);
    await openSpaceArea(page, "Tasks");
    await checkListed();
    return { title };

    async function checkListed() {
      const row = page.locator("main").getByText(title, { exact: true });
      await row.waitFor();
      assert.equal(await row.count(), 1, `S5: "${title}" is listed more than once.`);
    }
  });
}
