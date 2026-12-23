import { useCallback, useSyncExternalStore } from 'react';

import { APP_VERSION } from '@/shared/constants';
import type { InstallMode, ReleaseInfo } from '@/shared/types';

/**
 * Compares the numeric `major.minor.patch` cores of two version strings.
 * A pre-release or build suffix (`1.37.11-coagent.12`, `1.38.0+sha`) is
 * ignored: a fork build or a local pre-release of the same core is not older
 * than that release. Parsing the suffix into a part used to turn `11-coagent`
 * into NaN, read as 0, so every suffixed build looked out of date.
 * @returns positive if v1 > v2, negative if v1 < v2, 0 if equal
 */
export const compareVersions = (v1: string, v2: string) => {
  const core = (version: string) => version
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/, 1)[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const parts1 = core(v1);
  const parts2 = core(v2);

  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 !== p2) return p1 - p2;
  }
  return 0;
};

/** Values both the Sidebar and the About tab read from one shared version check. */
type VersionCheckState = {
  updateAvailable: boolean;
  latestVersion: string | null;
  releaseInfo: ReleaseInfo | null;
  installMode: InstallMode;
  runningVersion: string | null;
  restartRequired: boolean;
};

/** Subscribers and request lifecycle for one repository's version check. */
type VersionCheckStore = {
  state: VersionCheckState;
  listeners: Set<() => void>;
  pollTimer: ReturnType<typeof setInterval> | null;
  healthRequested: boolean;
  releaseRequestInFlight: boolean;
  lastReleaseAttemptAt: number;
};

const VERSION_CHECK_POLL_MS = 5 * 60 * 1000;

/** Initial snapshot; replaced, never mutated, whenever shared state changes. */
const INITIAL_VERSION_CHECK_STATE: VersionCheckState = {
  updateAvailable: false,
  latestVersion: null,
  releaseInfo: null,
  installMode: 'git',
  runningVersion: null,
  restartRequired: false,
};

/**
 * Shared per-repository version state, kept outside React so the always-mounted
 * Sidebar and an open Settings > About tab subscribe to one health fetch and
 * one release poll instead of each starting their own.
 */
const versionCheckStores = new Map<string, VersionCheckStore>();

function versionCheckKey(owner: string, repo: string): string {
  return `${owner}/${repo}`;
}

function getVersionCheckStore(key: string): VersionCheckStore {
  let store = versionCheckStores.get(key);
  if (!store) {
    store = {
      state: INITIAL_VERSION_CHECK_STATE,
      listeners: new Set(),
      pollTimer: null,
      healthRequested: false,
      releaseRequestInFlight: false,
      lastReleaseAttemptAt: 0,
    };
    versionCheckStores.set(key, store);
  }
  return store;
}

function setVersionCheckState(store: VersionCheckStore, patch: Partial<VersionCheckState>): void {
  store.state = { ...store.state, ...patch };
  for (const listener of store.listeners) {
    listener();
  }
}

function requestHealth(store: VersionCheckStore): void {
  if (store.healthRequested) {
    return;
  }
  store.healthRequested = true;
  void (async () => {
    try {
      const response = await fetch('/health');
      if (!response.ok) {
        throw new Error(`Health check failed with status ${response.status}`);
      }
      const data = await response.json();
      const patch: Partial<VersionCheckState> = {};
      if (data.installMode === 'npm' || data.installMode === 'git') {
        patch.installMode = data.installMode;
      }
      // `data.version` is the version the server process is actually running.
      // APP_VERSION is baked into the frontend bundle at build time, so a
      // mismatch means the package changed but the server still needs a restart.
      if (typeof data.version === 'string' && data.version.length > 0) {
        patch.runningVersion = data.version;
        patch.restartRequired = data.version !== APP_VERSION;
      }
      if (Object.keys(patch).length > 0) {
        setVersionCheckState(store, patch);
      }
    } catch {
      // A failed check must not latch: a later subscriber retries it.
      store.healthRequested = false;
    }
  })();
}

function requestLatestRelease(
  owner: string,
  repo: string,
  store: VersionCheckStore,
  immediate: boolean,
): void {
  if (store.releaseRequestInFlight) {
    return;
  }
  const now = Date.now();
  // A remount or StrictMode replay right after the first request reuses its
  // result instead of issuing the same GitHub call again.
  if (!immediate && now - store.lastReleaseAttemptAt < VERSION_CHECK_POLL_MS) {
    return;
  }
  store.releaseRequestInFlight = true;
  store.lastReleaseAttemptAt = now;
  void (async () => {
    try {
      const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`);
      if (!response.ok) {
        throw new Error(`GitHub release request failed with status ${response.status}`);
      }
      const data = await response.json();

      // Handle the case where there might not be any releases.
      if (data.tag_name) {
        const latest = String(data.tag_name).replace(/^v/, '');
        setVersionCheckState(store, {
          latestVersion: latest,
          updateAvailable: compareVersions(latest, APP_VERSION) > 0,
          releaseInfo: {
            title: data.name || data.tag_name,
            body: data.body || '',
            htmlUrl: data.html_url || `https://github.com/${owner}/${repo}/releases/latest`,
            publishedAt: data.published_at,
          },
        });
      } else {
        setVersionCheckState(store, {
          updateAvailable: false,
          latestVersion: null,
          releaseInfo: null,
        });
      }
    } catch (error) {
      console.error('Version check failed:', error);
      // A failed attempt must not throttle the next subscriber's retry.
      store.lastReleaseAttemptAt = 0;
      setVersionCheckState(store, {
        updateAvailable: false,
        latestVersion: null,
        releaseInfo: null,
      });
    } finally {
      store.releaseRequestInFlight = false;
    }
  })();
}

function subscribeVersionCheck(owner: string, repo: string, listener: () => void): () => void {
  const store = getVersionCheckStore(versionCheckKey(owner, repo));
  store.listeners.add(listener);

  // Both requests are no-ops while in flight or after success; a failed check
  // clears its guard so a later subscriber retries it.
  requestHealth(store);
  requestLatestRelease(owner, repo, store, false);
  if (store.listeners.size === 1 && !store.pollTimer) {
    store.pollTimer = setInterval(() => {
      requestLatestRelease(owner, repo, store, true);
    }, VERSION_CHECK_POLL_MS);
  }

  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0 && store.pollTimer) {
      clearInterval(store.pollTimer);
      store.pollTimer = null;
    }
  };
}

/**
 * Shared version and update status for the Sidebar and Settings > About tab.
 * Both consumers read the same module-level snapshot and subscriber count, so
 * only one health fetch and release poll run per repository.
 */
export const useVersionCheck = (owner: string, repo: string) => {
  const key = versionCheckKey(owner, repo);
  const subscribe = useCallback(
    (listener: () => void) => subscribeVersionCheck(owner, repo, listener),
    [owner, repo],
  );
  const getSnapshot = useCallback(() => getVersionCheckStore(key).state, [key]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...state, currentVersion: APP_VERSION };
};
