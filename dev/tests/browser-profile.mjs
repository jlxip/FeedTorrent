import { chromium, firefox, webkit } from '@playwright/test';
import { resolve } from 'node:path';
import { firefoxOptions } from './firefox.mjs';

export function persistentContext(browserName, profile, options = { headless: true }) {
  if (browserName === 'chromium')
    return chromium.launchPersistentContext(profile, { ...options, channel: 'chrome' });
  if (browserName === 'firefox')
    return firefox.launchPersistentContext(profile, { ...options, ...firefoxOptions() });
  if (browserName !== 'webkit') throw Error('Unknown browser: ' + browserName);
  // On macOS, WebKit puts OPFS under the user's Library even when IndexedDB
  // already uses the supplied profile. Keep both stores in the same fixture.
  if (process.platform !== 'darwin') return webkit.launchPersistentContext(profile, options);
  const env = { ...(options.env ?? process.env), CFFIXED_USER_HOME: resolve(profile) };
  return webkit.launchPersistentContext(profile, { ...options, env });
}
