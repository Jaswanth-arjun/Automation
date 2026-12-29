/**
 * Shared Chrome/Chromium path lookup.
 *
 * The same server runs on a Windows laptop and on Linux containers (Docker
 * installs Chromium at /usr/bin/chromium). Keeping one list here means a job
 * page or automation step that needs a browser finds it on every platform,
 * instead of reporting "a browser is required" on the deployed server.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import os from 'os';

const ENV_KEYS = ['CHROME_PATH', 'PUPPETEER_EXECUTABLE_PATH', 'CHROME_BIN'];

const SYSTEM_PATHS = [
  // Linux
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  // Windows
  'D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'D:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

export function chromePathCandidates() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.PROGRAMFILES || '';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || '';
  const home = os.homedir();
  return [
    ...ENV_KEYS.map((key) => String(process.env[key] || '').trim()),
    ...SYSTEM_PATHS,
    localAppData ? join(localAppData, 'Google\\Chrome\\Application\\chrome.exe') : '',
    programFiles ? join(programFiles, 'Google\\Chrome\\Application\\chrome.exe') : '',
    programFilesX86 ? join(programFilesX86, 'Google\\Chrome\\Application\\chrome.exe') : '',
    localAppData ? join(localAppData, 'Microsoft\\Edge\\Application\\msedge.exe') : '',
    home ? join(home, '.local', 'bin', 'google-chrome') : '',
  ].filter(Boolean);
}

export function findSystemChromePath() {
  for (const candidate of chromePathCandidates()) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* keep looking */ }
  }
  return '';
}

export function getSystemChromePath() {
  return findSystemChromePath();
}
