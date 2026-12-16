import { migrateHighlight } from './focus-outline.js';

// Stored data of features removed when the extension became MIA-only: runs in this browser and My Browser
// playbooks, meeting listening, AI fallback and remembered passwords. Stored playbooks
// stay until the user removes them from the side panel.
export const retiredLocalKeys = [
  'localPlaybookRoutes', 'presenterPacing',
  'rememberPasswords', 'passwordVaultGeneration', 'passwordVault',
  'aiFallback', 'aiFallbackProvider', 'anthropicApiKey', 'aiFallbackModel', 'openaiApiKey', 'openaiFallbackModel',
  'googleApiKey', 'googleFallbackModel', 'xaiApiKey', 'xaiFallbackModel'
];
export const oldPlaybooksKey = 'localPlaybookRoutes';
export const hasOldPlaybooks = value => Array.isArray(value) && value.length > 0;
export const retiredSessionKeys = ['meetListening', 'expiredVaultCapture'];
export const retiredDatabase = 'playbook-password-vault';
export const retiredAlarm = 'meet-listen-check';
export const retiredCleanupStatus = 'retiredCleanupStatus';
export const retiredCleanupRetry = 'retired-data-cleanup-retry';
// Send Mia records for Zoom and Teams meetings, which MIA's browser cannot join.
const retiredLaunch = /^miaMeetLaunch:(?:zoom|teams):/;

const retiredKeysIn = stored => Object.keys(stored).filter(key => retiredLaunch.test(key) ||
  (retiredLocalKeys.includes(key) && !(key === oldPlaybooksKey && hasOldPlaybooks(stored[key]))));

async function removeRetiredLocalData(local) {
  // presenterPacing holds the old highlight switch: move it first, and keep it for the next try if that fails.
  const migrated = await migrateHighlight(local).then(() => true, () => false);
  const keys = retiredKeysIn(await local.get(null)).filter(key => key !== 'presenterPacing' || migrated);
  if (keys.length) await local.remove(keys);
  return migrated && retiredKeysIn(await local.get(null)).length === 0;
}

async function removeRetiredSessionData(session) {
  await session.remove(retiredSessionKeys);
  const stored = await session.get(retiredSessionKeys);
  return retiredSessionKeys.every(key => !Object.hasOwn(stored, key));
}

async function removeRetiredVault(indexedDB) {
  const removed = await new Promise(resolve => {
    const request = indexedDB.deleteDatabase(retiredDatabase);
    request.onsuccess = () => resolve(true);
    request.onerror = request.onblocked = () => resolve(false);
  });
  return removed && (await indexedDB.databases()).every(database => database.name !== retiredDatabase);
}

export async function removeRetiredData({ local, session, alarms, indexedDB }) {
  const results = await Promise.allSettled([
    removeRetiredLocalData(local),
    removeRetiredSessionData(session),
    Promise.resolve().then(() => alarms.clear(retiredAlarm)).then(() => true),
    removeRetiredVault(indexedDB)
  ]);
  return results.every(result => result.status === 'fulfilled' && result.value === true);
}
