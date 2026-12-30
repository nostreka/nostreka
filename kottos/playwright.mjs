// SPDX-License-Identifier: MPL-2.0
// Shared Playwright browser and Nostreka web-app helpers for Kottos E2E scenarios.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { approveRequest } from "./remote.mjs";

const localPlaywrightEntry = fileURLToPath(new URL("node_modules/playwright/index.mjs", import.meta.url));

/** Loads Playwright from kottos/node_modules (or standard Node resolution). */
export async function loadPlaywright() {
  if (existsSync(localPlaywrightEntry)) {
    return import(pathToFileURL(localPlaywrightEntry).href);
  }
  try {
    return await import("playwright");
  } catch (error) {
    throw new Error(
      `Playwright is not installed. Run "npm --prefix kottos ci && npx --prefix kottos playwright install chromium". (${error.message})`,
    );
  }
}

/** Finds an existing Chromium executable without downloading one during a test run. */
export function resolveChromiumExecutable(chromium, explicitPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) throw new Error(`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist: ${explicitPath}`);
    return explicitPath;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* Fall back to system or cached Chrome. */ }

  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }

  const agentBrowserDir = join(homedir(), ".agent-browser", "browsers");
  if (existsSync(agentBrowserDir)) {
    const dirs = readdirSync(agentBrowserDir).filter(name => name.startsWith("chrome-")).sort().reverse();
    for (const dir of dirs) {
      const bin = join(agentBrowserDir, dir, "chrome");
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

/**
 * Launches headless Chromium via Playwright, returning the browser instance. On Ctrl+C Playwright ends the whole
 * process. Pass `handleSignals: false` when the caller closes the browser itself and still has to clean up.
 */
export async function launchBrowser({ executablePath, headless = true, handleSignals = true } = {}) {
  const pw = await loadPlaywright();
  const bin = resolveChromiumExecutable(pw.chromium, executablePath);
  if (!bin) {
    throw new Error(
      'No Chromium browser found. Run "npx --prefix kottos playwright install chromium" or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.',
    );
  }
  return pw.chromium.launch({ executablePath: bin, headless,
    handleSIGINT: handleSignals, handleSIGTERM: handleSignals, handleSIGHUP: handleSignals });
}

/** Runs fn(page, context) inside an isolated traced BrowserContext, always saving trace and screenshot. */
export async function withTracedPage(browser, {
  viewport = { width: 1280, height: 800 },
  locale = "en-US",
  tracePath,
  screenshotPath,
  onContext,
} = {}, fn) {
  const context = await browser.newContext({ viewport, locale });
  if (tracePath) {
    mkdirSync(dirname(tracePath), { recursive: true });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  }
  let page;
  try {
    if (onContext) await onContext(context);
    page = await context.newPage();
    const result = await fn(page, context);
    if (screenshotPath) {
      mkdirSync(dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: true });
    }
    return result;
  } catch (error) {
    if (page && screenshotPath) {
      try {
        mkdirSync(dirname(screenshotPath), { recursive: true });
        await page.screenshot({ path: screenshotPath, fullPage: true });
      } catch { /* Preserve the original failure. */ }
    }
    throw error;
  } finally {
    if (page) await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    if (tracePath) {
      try {
        await context.tracing.stop({ path: tracePath });
      } catch { /* Best-effort trace flush on failure. */ }
    }
    await context.close().catch(() => {});
  }
}

/** Approves a fresh browser session via kottos/nostreka.mjs web approve and waits for the desk UI. */
export async function approveBrowserSession(page, { origin, data, packageDir, remote, timeout = 30_000 }) {
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout });
  const requestButton = page.locator("#actions button.primary");
  await requestButton.waitFor({ state: "visible", timeout });
  await requestButton.click();

  const actions = page.locator("#actions[data-request]");
  await actions.waitFor({ state: "attached", timeout });
  const requestId = await actions.getAttribute("data-request");
  if (!requestId) throw new Error("Browser approval request ID did not appear in #actions[data-request].");

  await approveRequest({ data, packageDir, remote }, requestId, { timeout });

  await page.locator("#desk").waitFor({ state: "visible", timeout });
  await page.locator("#shortcuts button").first().waitFor({ state: "visible", timeout });
  return { requestId };
}

/** Navigates to the given Space via the Spaces shortcut and Space switcher. */
export async function openSpace(page, spaceName, { timeout = 30_000 } = {}) {
  const spacesShortcut = page.locator("#shortcuts button").filter({ hasText: /^Spaces\b/ }).first();
  await spacesShortcut.waitFor({ state: "visible", timeout });
  await spacesShortcut.click();

  const spaceButton = page.locator('.space-switch button').filter({
    hasText: new RegExp(`^${escapeRegExp(spaceName)}(?:\\d+\\+?)?$`),
  }).first();
  await spaceButton.waitFor({ state: "visible", timeout });
  await spaceButton.click();

  await page.locator("form.space-compose textarea").waitFor({ state: "visible", timeout });
}

/** Opens an area of the current Space page, such as Home, Tasks or Files. */
export async function openSpaceArea(page, area) {
  await page.locator(".space-nav button").filter({ hasText: new RegExp(`^${escapeRegExp(area)}(?:\\d+)?$`) }).click();
}

/** Starts a new thread in the given Space by sending its opening message from the Space page. */
export async function startThreadInSpace(page, spaceName, text, { timeout = 30_000 } = {}) {
  await openSpace(page, spaceName, { timeout });
  const input = page.locator("form.space-compose textarea");
  await input.fill(text);
  const startButton = page.locator("form.space-compose button.primary");
  await page.waitForFunction(
    () => {
      const btn = document.querySelector("form.space-compose button.primary");
      return Boolean(btn && !btn.disabled);
    },
    undefined,
    { timeout },
  );
  await startButton.click();
  await page.locator("[data-timeline-root]").waitFor({ state: "visible", timeout });
}

/** Types a message into the TipTap composer editor and clicks Send. */
export async function sendMessage(page, text, { timeout = 15_000 } = {}) {
  const editor = page.locator('[data-testid="composer-editor"]');
  await editor.waitFor({ state: "visible", timeout });
  await editor.click();
  await editor.fill(text);
  const sendButton = page.locator("[data-composer-send]");
  await sendButton.waitFor({ state: "visible", timeout });
  await page.waitForFunction(
    () => {
      const btn = document.querySelector("[data-composer-send]");
      return Boolean(btn && !btn.disabled);
    },
    undefined,
    { timeout },
  );
  await sendButton.click();
}

/** Reads visible timeline messages in DOM order. */
export async function readTimelineMessages(page) {
  return page.evaluate(() => {
    const root = document.querySelector("[data-timeline-root]");
    if (!root) return [];
    return [...root.querySelectorAll("article[data-message]")].map(article => {
      const role = article.classList.contains("user") ? "user"
        : article.classList.contains("assistant") ? "assistant"
        : article.className.trim();
      const body = article.querySelector(".body");
      return {
        id: article.dataset.message ?? "",
        role,
        streaming: Boolean(body?.classList.contains("streaming")),
        text: (body?.innerText ?? article.innerText ?? "").trim(),
      };
    });
  });
}

/** Repeats check() until it returns a truthy value. */
export async function waitForCondition(what, check, timeout = 30_000, signal) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() <= end) {
    signal?.throwIfAborted();
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error;
    }
    await delay(100, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${what}.${lastError ? ` Last error: ${lastError.message}` : ""}`);
}

/** Waits until the given assistant message has finished and returns the timeline. */
export async function waitForAssistantComplete(page, { assistantIndex, expectedText, timeout = 30_000, signal }) {
  return waitForCondition(
    `assistant message #${assistantIndex} containing "${expectedText}" to finish`,
    async () => {
      const messages = await readTimelineMessages(page);
      const assistants = messages.filter(m => m.role === "assistant");
      const target = assistants[assistantIndex];
      if (!target || target.streaming) return null;
      if (expectedText && !target.text.includes(expectedText)) return null;
      const stopVisible = await page.locator("[data-composer-stop]").isVisible().catch(() => false);
      if (stopVisible) return null;
      return messages;
    },
    timeout,
    signal,
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
