export const PREFERENCE_TTL_MS = 24 * 60 * 60 * 1000;
export type ExpiredPreferences = { count: number; last_expired_at: number };

export function mergePreferenceExpiry(a?: ExpiredPreferences, b?: ExpiredPreferences): ExpiredPreferences | undefined {
  if (!a || !b) return a ?? b;
  return { count: a.count + b.count, last_expired_at: Math.max(a.last_expired_at, b.last_expired_at) };
}
