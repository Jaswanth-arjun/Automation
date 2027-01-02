/**
 * Chrome profile helper using Puppeteer.
 *
 * Every automation here drives the same saved LinkedIn Chrome profile. When an
 * earlier run is killed, its headless Chrome keeps the profile directory open
 * and Chrome refuses to start a second instance with it, which Puppeteer
 * reports as "Failed to launch the browser process". Freeing the profile before
 * a launch is what makes campaigns start again instead of failing every time.
 */

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import puppeteer from 'puppeteer-core';

const PROFILE_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

const LAUNCH_FAILURE = /user data directory is already in use|failed to launch|browser process|connection closed|target closed|ECONNREFUSED|ECONNRESET|socket hang up|websocket|undefined/i;

/**
 * Puppeteer 24+ exposes `browser.connected`; older mocks used `disconnected`.
 * Checking the wrong property made dead browsers look reusable forever.
 */
export function isBrowserAlive(browser) {
  if (!browser) return false;
  if (typeof browser.connected === 'boolean') return browser.connected;
  if (typeof browser.isConnected === 'function') {
    try { return browser.isConnected(); } catch { return false; }
  }
  if (typeof browser.disconnected === 'boolean') return !browser.disconnected;
  return true;
}

/** Chrome processes whose command line points at this profile directory. */
export function chromePidsUsingProfile(userDataDir) {
  if (process.platform !== 'win32' || !userDataDir) return [];
  // Passed as a separate argument (no shell), so no nested quoting can break
  // the query — the previous inline one-liner silently matched nothing.
  const script = [
    `$dir = '${String(userDataDir).replace(/'/g, "''")}'`,
    'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" |',
    '  Where-Object { $_.CommandLine -like "*$dir*" } |',
    '  ForEach-Object { $_.ProcessId }',
  ].join('\n');
  try {
    const result = spawnSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', timeout: 25000 },
    );
    return String(result.stdout || '')
      .split(/\s+/)
      .filter((value) => /^\d+$/.test(value))
      .map(Number);
  } catch {
    return [];
  }
}

/** Remove the singleton files an unclean Chrome shutdown leaves behind. */
export function clearProfileLocks(userDataDir) {
  for (const name of PROFILE_LOCK_FILES) {
    const file = join(userDataDir, name);
    if (!existsSync(file)) continue;
    try { unlinkSync(file); } catch {}
  }
}

/**
 * Terminate every Chrome still holding this profile and wait until the
 * directory is free. Returns true when nothing is left using it.
 */
export async function freeChromeProfile(userDataDir, { attempts = 6, waitMs = 700 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const pids = chromePidsUsingProfile(userDataDir);
    if (!pids.length) return true;
    for (const pid of pids) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 20000 });
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return chromePidsUsingProfile(userDataDir).length === 0;
}

/** Port an already running automation Chrome on this profile listens on. */
export function profileDevToolsPort(userDataDir) {
  try {
    const [port] = String(readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8')).split('\n');
    const value = parseInt(port, 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

// Two launches on the same profile must never interleave: each run clears
// Chrome processes using the directory first, so an interleaved launch would
// kill the browser the other call is still connecting to.
const launchQueues = new Map();

function withProfileLaunchLock(userDataDir, task) {
  const key = String(userDataDir || '').toLowerCase();
  const previous = launchQueues.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const settled = run.finally(() => {
    if (launchQueues.get(key) === settled) launchQueues.delete(key);
  });
  launchQueues.set(key, settled);
  return run;
}

/**
 * Launch Chrome on the saved profile, clearing an abandoned automation browser
 * (or the lock files it left) first when Chrome reports the profile is busy.
 */
export async function launchProfileBrowser({
  chromePath,
  userDataDir,
  headless = true,
  defaultViewport = null,
  protocolTimeout = Number(process.env.CHROME_PROTOCOL_TIMEOUT_MS) || 300_000,
  args = [],
}) {
  if (!userDataDir) throw new Error('No Chrome profile directory is configured for this account.');
  if (!chromePath) throw new Error('Chrome browser not found on this machine.');
  mkdirSync(userDataDir, { recursive: true });

  return withProfileLaunchLock(userDataDir, async () => {
  const launch = () => puppeteer.launch({
    headless,
    executablePath: chromePath,
    userDataDir,
    defaultViewport,
    protocolTimeout,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--remote-allow-origins=*',
      ...(headless === false ? ['--window-position=80,60', '--window-size=1365,900'] : []),
      ...args,
    ],
  });

  // Kill anything left over from a previous run before the first attempt: a
  // live orphan on this profile guarantees the launch would fail.
  const freed = await freeChromeProfile(userDataDir);
  clearProfileLocks(userDataDir);

  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const browser = await launch();
      if (headless === false) {
        const pages = await browser.pages().catch(() => []);
        await pages[0]?.bringToFront().catch(() => {});
      }
      return browser;
    } catch (err) {
      lastError = err;
      const detail = String(err?.message || err || '');
      if (!LAUNCH_FAILURE.test(detail)) throw err;
      if (attempt === 0) {
        await freeChromeProfile(userDataDir);
        clearProfileLocks(userDataDir);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }

  const detail = String(lastError?.message || lastError || 'Unknown Chrome startup error').trim();
  const stillLocked = !freed && chromePidsUsingProfile(userDataDir).length > 0;
  const hint = stillLocked
    ? 'A Chrome window is still using this saved profile and could not be closed automatically — close it, then resume.'
    : 'The saved profile could not be opened.';
  throw new Error(`${hint} ${detail.slice(0, 400)}`.trim());
  });
}

const TRANSIENT_NAV_ERROR = /ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_CONNECTION_ABORTED|ERR_TIMED_OUT|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_EMPTY_RESPONSE|TimeoutError|Navigation timeout/i;

const PAGE_STALL_CODE = 'LINKEDIN_PAGE_STALLED';
const PROTOCOL_TIMEOUT_PATTERN = /Runtime\.(?:callFunctionOn|evaluate|evaluateHandle) timed out|Increase the 'protocolTimeout'|protocolTimeout|protocol timeout/i;
const RECOVERABLE_PAGE_ERROR = /Runtime\.(?:callFunctionOn|evaluate|evaluateHandle) timed out|Increase the 'protocolTimeout'|protocolTimeout|protocol timeout|Navigation timeout|TimeoutError|Target closed|Session closed|page has been closed|detached from target|detached frame|frame was detached|Execution context was destroyed|cannot find context with specified id|ERR_TIMED_OUT|ERR_CONNECTION_(?:RESET|ABORTED|CLOSED|REFUSED)|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_EMPTY_RESPONSE|ERR_NAME_NOT_RESOLVED|socket hang up|ECONNRESET|ECONNREFUSED|stopped responding/i;

/**
 * True when the page/CDP connection stopped answering (our own watchdog or
 * Puppeteer's protocolTimeout) rather than a normal page-script error.
 */
export function isPageStallError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (err.code === PAGE_STALL_CODE) return true;
  if (PROTOCOL_TIMEOUT_PATTERN.test(String(err.message || err))) return true;
  if (err.cause && err.cause !== err) return isPageStallError(err.cause, depth + 1);
  return false;
}

/** Errors that a fresh tab / browser relaunch can recover from. */
export function isRecoverablePageError(err, depth = 0) {
  if (!err || depth > 4) return false;
  if (err.code === PAGE_STALL_CODE) return true;
  if (RECOVERABLE_PAGE_ERROR.test(String(err.message || err))) return true;
  if (err.cause && err.cause !== err) return isRecoverablePageError(err.cause, depth + 1);
  return false;
}

function pageStallError(label, timeoutMs) {
  const seconds = Math.max(1, Math.round(Number(timeoutMs) / 1000));
  const err = new Error(`${label} stopped responding after ${seconds}s.`);
  err.code = PAGE_STALL_CODE;
  return err;
}

const GUARDED_PAGE_METHODS = new Set([
  'evaluate', 'evaluateHandle', 'evaluateOnNewDocument', 'eval', 'evalOnNewDocument',
  '$eval', '$$eval', '$', '$$', 'waitForFunction', 'waitForSelector', 'waitForXPath',
  'waitForNetworkIdle', 'waitForNavigation', 'waitForFileChooser', 'waitForDevicePrompt',
  'click', 'type', 'select', 'focus', 'hover', 'tap', 'screenshot', 'pdf', 'content',
  'title', 'setContent', 'addScriptTag', 'addStyleTag', 'bringToFront',
  'createCDPSession', 'setViewport', 'emulateMediaType', 'setExtraHTTPHeaders',
  'setUserAgent', 'authenticate', 'setCookie', 'deleteCookie', 'cookies', 'metrics',
]);
const GUARDED_NAVIGATION_METHODS = new Set(['goto', 'reload', 'goBack', 'goForward']);
const GUARDED_HANDLE_METHODS = new Set([
  'click', 'tap', 'type', 'press', 'focus', 'hover', 'scrollIntoView', 'screenshot',
  'evaluate', 'evaluateHandle', 'uploadFile', 'select', 'fill', 'drag', 'drop',
  'accept', 'dismiss', 'setFiles', 'touchStart', 'touchMove', 'touchEnd',
]);
const GUARDED_MOUSE_METHODS = new Set([
  'move', 'down', 'up', 'click', 'wheel', 'reset', 'drag', 'dragAndDrop',
  'dragEnter', 'dragOver', 'dragExit',
]);
const GUARDED_KEYBOARD_METHODS = new Set([
  'down', 'up', 'press', 'type', 'sendCharacter', 'insertText',
]);
const WAIT_METHODS = new Set([
  'waitForFunction', 'waitForSelector', 'waitForXPath', 'waitForNetworkIdle',
  'waitForNavigation', 'waitForFileChooser', 'waitForDevicePrompt',
]);

// Calls such as waitForFunction(() => ..., { timeout: 300000 }) intentionally
// wait much longer than the default action watchdog (the human login wait).
// Honour an explicit larger timeout instead of cutting that wait short.
function explicitTimeoutFromArgs(args) {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    const arg = args[i];
    if (arg && typeof arg === 'object' && typeof arg.timeout === 'number'
      && Number.isFinite(arg.timeout) && arg.timeout > 0) {
      return arg.timeout;
    }
  }
  return null;
}

/**
 * Wrap a Puppeteer page with a per-operation watchdog. A busy JS dialog, a
 * frozen renderer or a wedged CDP session can otherwise leave page.evaluate()
 * hanging until protocolTimeout (5 minutes) and abort the whole campaign.
 * After the first timeout every later call on that page fails immediately so
 * the caller can close the tab and continue on a fresh one.
 */
export function guardPage(page, {
  actionTimeoutMs = Number(process.env.CHROME_PAGE_ACTION_TIMEOUT_MS) || 20000,
  navigationTimeoutMs = Number(process.env.CHROME_PAGE_NAV_TIMEOUT_MS) || 75000,
  label = 'LinkedIn page',
} = {}) {
  if (!page) return page;
  let stalled = null;
  const handleCache = new WeakMap();
  const rawHandles = new WeakMap();

  const guardHandle = (handle) => {
    if (!handle || typeof handle !== 'object') return handle;
    if (handleCache.has(handle)) return handleCache.get(handle);
    const proxy = new Proxy(handle, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'asElement') return (...args) => guardHandle(value.apply(target, args));
        if (!GUARDED_HANDLE_METHODS.has(prop)) return value.bind(target);
        return (...args) => guardedCall(
          () => value.apply(target, args),
          actionTimeoutMs,
          `${label} ${String(prop)}()`,
        );
      },
    });
    handleCache.set(handle, proxy);
    rawHandles.set(proxy, handle);
    return proxy;
  };

  // Element handles are wrapped too, but Puppeteer needs the real handle
  // object when it is passed back as an evaluate()/evaluateHandle() argument.
  const unwrapArgs = (args) => args.map((arg) => (
    arg && typeof arg === 'object' && rawHandles.has(arg) ? rawHandles.get(arg) : arg
  ));

  const guardedCall = (fn, timeoutMs, opLabel) => {
    if (stalled) return Promise.reject(stalled);
    let timer = null;
    let invocation;
    try {
      invocation = Promise.resolve(fn());
    } catch (err) {
      return Promise.reject(err);
    }
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        stalled = pageStallError(opLabel, timeoutMs);
        reject(stalled);
      }, timeoutMs);
    });
    return Promise.race([invocation, timeout])
      .catch((err) => {
        if (isPageStallError(err) && !stalled) stalled = err;
        throw err;
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  };

  const guardNamespace = (owner, methods, prefix) => {
    if (!owner) return owner;
    return new Proxy(owner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof prop !== 'string' || typeof value !== 'function') return value;
        if (!methods.has(prop)) return value.bind(target);
        return (...args) => guardedCall(
          () => value.apply(target, args),
          actionTimeoutMs,
          `${prefix} ${prop}()`,
        );
      },
    });
  };

  const methodCache = new Map();
  let mouseProxy = null;
  let keyboardProxy = null;

  return new Proxy(page, {
    get(target, prop) {
      if (prop === '__guardedPage') return true;
      if (prop === '__pageStalled') return stalled;
      if (prop === '__rawPage') return target;
      const value = Reflect.get(target, prop, target);
      if (prop === 'mouse') {
        mouseProxy ||= guardNamespace(value, GUARDED_MOUSE_METHODS, `${label} mouse`);
        return mouseProxy;
      }
      if (prop === 'keyboard') {
        keyboardProxy ||= guardNamespace(value, GUARDED_KEYBOARD_METHODS, `${label} keyboard`);
        return keyboardProxy;
      }
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      const guarded = GUARDED_PAGE_METHODS.has(prop) || GUARDED_NAVIGATION_METHODS.has(prop);
      if (!guarded) return value.bind(target);
      if (methodCache.has(prop)) return methodCache.get(prop);
      const baseTimeoutMs = GUARDED_NAVIGATION_METHODS.has(prop) ? navigationTimeoutMs : actionTimeoutMs;
      const call = (...args) => {
        const explicit = (WAIT_METHODS.has(prop) || GUARDED_NAVIGATION_METHODS.has(prop))
          ? explicitTimeoutFromArgs(args)
          : null;
        const timeoutMs = explicit ? Math.max(baseTimeoutMs, explicit + 2500) : baseTimeoutMs;
        return guardedCall(
          () => value.apply(target, unwrapArgs(args)),
          timeoutMs,
          `${label} ${String(prop)}()`,
        );
      };
      let wrapped = call;
      if (prop === '$') {
        wrapped = (...args) => call(...args).then((handle) => guardHandle(handle));
      } else if (prop === '$$') {
        wrapped = (...args) => call(...args).then((handles) => (
          Array.isArray(handles) ? handles.map((handle) => guardHandle(handle)) : handles
        ));
      } else if (prop === 'evaluateHandle') {
        wrapped = (...args) => call(...args).then((handle) => guardHandle(handle));
      }
      methodCache.set(prop, wrapped);
      return wrapped;
    },
  });
}

/**
 * Navigate with automatic retry on transient Chrome network glitches
 * (e.g. ERR_NETWORK_CHANGED when Chrome first opens on Windows).
 */
export async function safeGoto(page, url, options = { waitUntil: 'domcontentloaded', timeout: 60000 }, retries = 3) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      return await page.goto(url, options);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || '');
      if (!TRANSIENT_NAV_ERROR.test(msg) || attempt === retries - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}
