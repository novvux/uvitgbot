export const TOP_WINDOWS = [
  { label: "All time", button: "All", days: 0 },
  { label: "Today (UTC)", button: "Today", days: 1 },
  { label: "Last 7 UTC days", button: "7 days", days: 7 },
  { label: "Last 30 UTC days", button: "30 days", days: 30 },
] as const;
export const TOP_SORTS = ["Most messages", "Fewest messages", "Recent activity", "Name A–Z", "Name Z–A"] as const;
export const TOP_MINIMUMS = [1, 5, 20, 100] as const;
export const TOP_PAGE_SIZE = 10;
export const TOP_MAX_PAGE = 9999;
export const TOP_HISTORY_DAYS = 30;
export const SECONDS_PER_DAY = 86_400;

export type TopOptions = { window: number; sort: number; minimum: number; mine: boolean; page: number };
export const DEFAULT_TOP: TopOptions = { window: 0, sort: 0, minimum: 0, mine: false, page: 0 };

export function utcDay(unixSeconds = Date.now() / 1000): number {
  return Math.floor(unixSeconds / SECONDS_PER_DAY);
}
