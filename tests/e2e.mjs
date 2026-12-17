import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const EXT_ID = "bnphldjahaddbdkgffnondpbjfidonha";
const HOST_NAME = "com.agypanel.host";
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

const HOST_BIN = path.join(
  ROOT,
  "native-host",
  "target",
  "release",
  IS_WIN ? "nara-host.exe" : "nara-host",
);
if (!fs.existsSync(HOST_BIN)) {
  throw new Error(`Missing compiled release binary: ${HOST_BIN}`);
}

const ARTIFACTS = path.join(HERE, "artifacts");
fs.mkdirSync(ARTIFACTS, { recursive: true });

const tmpBase = IS_WIN ? os.tmpdir() : "/tmp";
const tmpRoot = fs.mkdtempSync(path.join(tmpBase, "ne2e-"));
const testHome = path.join(tmpRoot, "home");
const userDataDir = path.join(tmpRoot, "chrome-profile");
const mockBin = path.join(testHome, ".local", "bin");
const modeFile = path.join(tmpRoot, "mode.txt");
const mockScript = path.join(HERE, "mock-agy.mjs");

fs.mkdirSync(mockBin, { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });

function setMode(m) {
  fs.writeFileSync(modeFile, m, "utf8");
}

// Create mock agy executable inside <testHome>/.local/bin (searched automatically by nara-host!)
if (IS_WIN) {
  const cmdPath = path.join(mockBin, "agy.cmd");
  const bat = [
    "@echo off",
    `set "MOCK_AGY_MODE_FILE=${modeFile}"`,
    `"${process.execPath}" "${mockScript}" %*`,
    "",
  ].join("\r\n");
  fs.writeFileSync(cmdPath, bat, "ascii");
} else {
  const shPath = path.join(mockBin, "agy");
  const sh = [
    "#!/bin/sh",
    `export MOCK_AGY_MODE_FILE="${modeFile}"`,
    `exec "${process.execPath}" "${mockScript}" "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(shPath, sh, { mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
}

const sep = IS_WIN ? ";" : ":";
const testEnv = {
  ...process.env,
  PATH: `${mockBin}${sep}${process.env.PATH || ""}`,
  MOCK_AGY_MODE_FILE: modeFile,
};
if (!IS_WIN) {
  testEnv.HOME = testHome;
} else {
  // On Windows, keep real LOCALAPPDATA on CI if desired, or ensure USERPROFILE points to testHome
  // so util::find_agy() finds %USERPROFILE%\.local\bin\agy.cmd even when Chrome strips PATH.
  if (process.env.CI) {
    testEnv.USERPROFILE = testHome;
  } else {
    // Also place agy.cmd in the real user profile only in CI; locally copy into PATH
  }
}

let browser = null;
let page = null;
try {
  // 1. Run nara-host setup in "ok" mode
  setMode("ok");
  console.log("Running nara-host setup...");
  execFileSync(HOST_BIN, ["setup"], { env: testEnv, stdio: "inherit" });

  // 2. Ensure Chrome's custom --user-data-dir also sees NativeMessagingHosts on Linux/macOS
  if (!IS_WIN) {
    const srcManifest = IS_MAC
      ? path.join(testHome, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts", `${HOST_NAME}.json`)
      : path.join(testHome, ".config", "google-chrome", "NativeMessagingHosts", `${HOST_NAME}.json`);
    assert.ok(fs.existsSync(srcManifest), `Missing generated manifest at ${srcManifest}`);
    const profileNmh = path.join(userDataDir, "NativeMessagingHosts");
    fs.mkdirSync(profileNmh, { recursive: true });
    fs.copyFileSync(srcManifest, path.join(profileNmh, `${HOST_NAME}.json`));
  } else {
    const regOut = execFileSync("reg", ["query", `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`], { encoding: "utf8" });
    assert.match(regOut, /com\.agypanel\.host\.json/i);
  }

  // 3. Launch Chrome (via Puppeteer's Chrome for Testing) with the unpacked extension
  setMode("need_login");
  console.log("Launching Chrome with Nara extension...");
  const executablePath = puppeteer.executablePath();
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    userDataDir,
    env: testEnv,
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--window-size=440,780",
    ],
  });

  page = await browser.newPage();
  await page.setViewport({ width: 420, height: 740 });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(`chrome-extension://${EXT_ID}/panel.html`, { waitUntil: "domcontentloaded" });

  // Check 1: need_login gate + Copy diagnostics button
  await page.waitForSelector("#setupGate:not([hidden]) .gate-badge", { timeout: 15000 });
  await page.waitForFunction(
    () => (document.querySelector(".gate-badge")?.textContent || "").includes("Not signed in"),
    { timeout: 15000 },
  );
  await page.screenshot({ path: path.join(ARTIFACTS, "01-need-login.png") });
  await page.click(".gate-diag");
  console.log("Check 1 passed: need_login gate rendered & Copy diagnostics clicked.");

  // Check 2: crash fast-fail (never stuck on "Checking...")
  setMode("crash");
  await page.click(".gate-btn");
  await page.waitForFunction(
    () => (document.querySelector(".gate-detail")?.textContent || "").includes("Simulated agy crash"),
    { timeout: 15000 },
  );
  await page.screenshot({ path: path.join(ARTIFACTS, "02-crash-error.png") });
  console.log("Check 2 passed: crash fast-fail displayed exact stderr message.");

  // Check 3: auto-connect when agy recovers + chat round-trip
  setMode("ok");
  await page.waitForFunction(
    () => Boolean(document.querySelector("#setupGate")?.hidden),
    { timeout: 20000 },
  );
  await page.waitForSelector("#input", { timeout: 10000 });
  await page.type("#input", "Ping");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => [...document.querySelectorAll(".msg.agent .agent-body")].some((el) => el.textContent.includes("Hello from mock agy E2E!")),
    { timeout: 15000 },
  );
  await page.screenshot({ path: path.join(ARTIFACTS, "03-chat-ready.png") });
  console.log("Check 3 passed: auto-connected and completed chat turn.");

  // Check 4: /usage card rendering
  await page.click("#usageBtn");
  await page.waitForFunction(
    () => {
      const card = document.querySelector(".usage-card");
      return card && card.textContent.includes("Weekly Limit") && card.textContent.includes("5-Hour Limit");
    },
    { timeout: 15000 },
  );
  await page.screenshot({ path: path.join(ARTIFACTS, "04-usage-card.png") });
  console.log("Check 4 passed: /usage quota card rendered cleanly.");

  assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join("; ")}`);
  console.log("ALL E2E CHECKS PASSED!");
} catch (err) {
  if (page) {
    try {
      await page.screenshot({ path: path.join(ARTIFACTS, "debug-error.png") });
      const gateText = await page.evaluate(() => document.querySelector("#setupGate")?.innerText || "");
      console.error("E2E FAILURE GATE TEXT:\n" + gateText);
    } catch {}
  }
  throw err;
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  try {
    execFileSync(HOST_BIN, ["uninstall"], { env: testEnv, stdio: "inherit" });
  } catch (e) {
    console.warn("Warning during uninstall cleanup:", e.message);
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
