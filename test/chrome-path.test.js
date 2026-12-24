import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromePathCandidates, findSystemChromePath, getSystemChromePath } from '../lib/chrome-path.js';

test('browser lookup checks Linux, macOS and Windows install locations', () => {
  const candidates = chromePathCandidates();
  for (const expected of [
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]) {
    assert.ok(candidates.includes(expected), `expected ${expected} in browser candidates`);
  }
  assert.ok(candidates.some((candidate) => /chrome\.exe$/i.test(candidate)), 'Windows Chrome path must be checked');
});

test('browser lookup uses a working CHROME_PATH or PUPPETEER_EXECUTABLE_PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-chrome-'));
  const fakeChrome = path.join(dir, process.platform === 'win32' ? 'chrome.exe' : 'chromium');
  const fakeChromium = path.join(dir, process.platform === 'win32' ? 'msedge.exe' : 'google-chrome');
  fs.writeFileSync(fakeChrome, '');
  fs.writeFileSync(fakeChromium, '');
  const saved = {
    CHROME_PATH: process.env.CHROME_PATH,
    PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH,
    CHROME_BIN: process.env.CHROME_BIN,
  };
  try {
    delete process.env.PUPPETEER_EXECUTABLE_PATH;
    delete process.env.CHROME_BIN;
    process.env.CHROME_PATH = fakeChrome;
    assert.equal(findSystemChromePath(), fakeChrome);
    assert.equal(getSystemChromePath(), fakeChrome);

    delete process.env.CHROME_PATH;
    process.env.PUPPETEER_EXECUTABLE_PATH = fakeChromium;
    assert.equal(findSystemChromePath(), fakeChromium);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
