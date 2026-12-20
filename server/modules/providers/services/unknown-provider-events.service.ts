/**
 * Observability for provider events this server does not know how to render.
 *
 * A provider upgrade can add a frame type before CloudCLI learns it. The run
 * must keep going (an unknown shape is absorbed, never thrown), but silently
 * dropping it hides the mismatch from everyone. This module counts unknown
 * shapes per provider and logs each `provider + shape` once, so a new frame
 * type is visible in logs and in `GET /api/providers/unknown-events` without
 * one bad provider flooding the log on every turn.
 */

const MAX_SHAPE_LENGTH = 120;
/** Bounded head of the first payload seen for a shape, so a new frame can be diagnosed. */
const MAX_SAMPLE_LENGTH = 240;

export type UnknownProviderEventCount = {
  provider: string;
  shape: string;
  count: number;
  /** Bounded JSON head of the first occurrence's payload, when a caller supplied one. */
  sample?: string;
};

const counts = new Map<string, UnknownProviderEventCount>();
const warned = new Set<string>();

function describeSample(sample: unknown): string | undefined {
  if (sample === undefined) {
    return undefined;
  }
  let text: string;
  try {
    text = JSON.stringify(sample) ?? String(sample);
  } catch {
    return undefined;
  }
  return text.length > MAX_SAMPLE_LENGTH ? `${text.slice(0, MAX_SAMPLE_LENGTH)}…` : text;
}

function normalizeShape(shape: string): string {
  const trimmed = shape.trim();
  if (!trimmed) {
    return 'unknown';
  }
  return trimmed.length > MAX_SHAPE_LENGTH ? `${trimmed.slice(0, MAX_SHAPE_LENGTH)}…` : trimmed;
}

/**
 * Records one unknown event shape. Returns true when this call emitted the
 * first warning for that shape, which is what tests assert on.
 *
 * `sample` is optional; when supplied it is kept truncated (240 chars) on the
 * first occurrence only and exposed through the diagnostics snapshot. Consumed
 * by every provider runtime's unknown-frame branch.
 */
export function reportUnknownProviderEvent(provider: string, shape: string, sample?: unknown): boolean {
  const normalizedShape = normalizeShape(shape);
  const key = `${provider}:${normalizedShape}`;

  const existing = counts.get(key);
  if (existing) {
    existing.count += 1;
    if (existing.sample === undefined) {
      const described = describeSample(sample);
      if (described !== undefined) {
        existing.sample = described;
      }
    }
  } else {
    const described = describeSample(sample);
    counts.set(key, {
      provider,
      shape: normalizedShape,
      count: 1,
      ...(described !== undefined ? { sample: described } : {}),
    });
  }

  if (warned.has(key)) {
    return false;
  }

  warned.add(key);
  console.warn(
    `[providers] Unknown ${provider} event shape "${normalizedShape}"; the run continues and further occurrences are counted.`,
  );
  return true;
}

/** Snapshot for the diagnostics endpoint, most frequent first. */
export function getUnknownProviderEventCounts(): UnknownProviderEventCount[] {
  return [...counts.values()]
    .map((entry) => ({ ...entry }))
    .sort((left, right) => right.count - left.count || left.provider.localeCompare(right.provider) || left.shape.localeCompare(right.shape));
}

/** Test-only: process-lifetime counters must not leak between cases. */
export function resetUnknownProviderEventCountsForTests(): void {
  counts.clear();
  warned.clear();
}
