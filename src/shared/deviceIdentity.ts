/**
 * This client's stable device identity.
 *
 * The id is minted once per browser profile (or desktop install) and sent on
 * sign-in, so the server can list and revoke that device without touching the
 * others. It is deliberately not a fingerprint: clearing site data simply
 * produces a new device, which is the honest outcome.
 */

const DEVICE_ID_KEY = 'cloudcli-device-id';

let memoryDeviceId: string | null = null;

function mintDeviceId(): string {
  const cryptoApi = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  // getRandomValues is available far more widely than randomUUID; fall back to
  // a UUID-shaped id so the server's id pattern accepts it.
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getDeviceId(): string {
  if (memoryDeviceId) {
    return memoryDeviceId;
  }
  try {
    const stored = localStorage.getItem(DEVICE_ID_KEY);
    if (stored) {
      memoryDeviceId = stored;
      return stored;
    }
  } catch {
    // Private modes and embedded webviews can deny storage; the in-memory id
    // still keeps this session consistent.
  }
  memoryDeviceId = mintDeviceId();
  try {
    localStorage.setItem(DEVICE_ID_KEY, memoryDeviceId);
  } catch {
    // See above: a non-persistent id is still a valid device for this session.
  }
  return memoryDeviceId;
}

/** Keeps the id the server answered with, for a client that had none to offer. */
export function rememberDeviceId(deviceId: unknown): void {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    return;
  }
  memoryDeviceId = deviceId.trim();
  try {
    localStorage.setItem(DEVICE_ID_KEY, memoryDeviceId);
  } catch {
    // The in-memory copy is enough for this session.
  }
}

type CapacitorGlobal = { getPlatform?: () => string };

function capacitorPlatform(): string | null {
  const capacitor = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
  if (!capacitor || typeof capacitor.getPlatform !== 'function') {
    return null;
  }
  try {
    return capacitor.getPlatform();
  } catch {
    return null;
  }
}

export function getDevicePlatform(): string {
  const platform = capacitorPlatform();
  if (platform) {
    return platform;
  }
  return 'web';
}

function readUserAgent(): string {
  return typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
    ? navigator.userAgent
    : '';
}

/** A short human label for the device list; deliberately coarse. */
export function getDeviceName(): string {
  const userAgent = readUserAgent();
  const platform = getDevicePlatform();

  const os = /iPhone/.test(userAgent) ? 'iPhone'
    : /iPad/.test(userAgent) ? 'iPad'
      : /Android/.test(userAgent) ? 'Android'
        : /Macintosh|Mac OS X/.test(userAgent) ? 'macOS'
          : /Windows/.test(userAgent) ? 'Windows'
            : /Linux/.test(userAgent) ? 'Linux'
              : platform === 'ios' ? 'iOS'
                : platform === 'android' ? 'Android'
                  : 'Unknown OS';

  const browser = /Edg\//.test(userAgent) ? 'Edge'
    : /Firefox\//.test(userAgent) ? 'Firefox'
      : /Chrome\//.test(userAgent) ? 'Chrome'
        : /Safari\//.test(userAgent) ? 'Safari'
          : platform === 'web' ? 'Browser'
            : platform;

  return `${browser} on ${os}`;
}
