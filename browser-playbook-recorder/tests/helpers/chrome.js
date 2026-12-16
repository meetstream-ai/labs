import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function exists(path) {
  if (!path) return false;
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return false;
  }
}

export async function findTestChrome(t) {
  const { default: puppeteer, PuppeteerNode } = await import('puppeteer');
  const override = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (await exists(override)) return { puppeteer, executablePath: override, branded: true };

  // Puppeteer also reads the override into its configuration. Bypass a stale path for the cache lookup.
  const configuration = await puppeteer.configuration();
  const cacheBrowser = configuration.executablePath || (configuration.defaultBrowser ?? 'chrome') !== 'chrome'
    ? new PuppeteerNode({
      isPuppeteerCore: false,
      configuration: async () => ({ ...configuration, executablePath: undefined, defaultBrowser: 'chrome' })
    })
    : puppeteer;
  const downloaded = await cacheBrowser.executablePath();
  if (await exists(downloaded)) return { puppeteer, executablePath: downloaded, branded: false };

  const windowsRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA, 'C:/Program Files'];
  const paths = {
    win32: windowsRoots.filter(Boolean).map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']
  };
  for (const executablePath of paths[process.platform] ?? []) {
    if (await exists(executablePath)) return { puppeteer, executablePath, branded: true };
  }

  const reason = 'Chrome was not found. Install Google Chrome or set PUPPETEER_EXECUTABLE_PATH.';
  if (process.env.CI !== undefined) throw new Error(reason);
  t.skip(reason);
}
