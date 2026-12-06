const FILTER_KEY = "babble:filters:v1";
const MAX_FILTERS = 12;
const MODEL_FILTER_TTL_MS = 24 * 60 * 60 * 1000;

type Kv = DurableObjectStorage["kv"];
export type KeywordFilter = { keyword: string; source: "admin" | "reader" | "chat"; expiresAt?: number };
export type FilterTrigger = { keyword: string; revision: number };
export type KeywordAction = { op: "add" | "remove"; keyword: string };
export type FilterAction = KeywordAction | { op: "clear" };
export type FilterResult = "added" | "removed" | "cleared" | "not_found" | "invalid_keyword" | "full" | "admin_owned" | "inactive" | "not_observed";

function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().replace(/ё/gu, "е").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

export function normalizeKeyword(input: string): string | undefined {
  const value = input.trim();
  if (value.length > 48 || !/^[\p{L}\p{M}\p{N}\s-]+$/u.test(value) || !/\p{L}/u.test(value)) return;
  const parts = words(value);
  const keyword = parts.join(" ");
  if (parts.length <= 4 && keyword.length >= 3 && keyword.length <= 48) return keyword;
}

export function matchesKeyword(text: string, keyword: string): boolean {
  return ` ${words(text).join(" ")} `.includes(` ${keyword} `);
}

export function listFilters(kv: Kv, now: number): KeywordFilter[] {
  return (kv.get<KeywordFilter[]>(FILTER_KEY) ?? []).filter((filter) => filter.expiresAt === undefined || filter.expiresAt > now);
}

export function matchFilter(kv: Kv, text: string, now: number): string | undefined {
  const filters = listFilters(kv, now);
  if (!filters.length) return;
  const normalized = ` ${words(text).join(" ")} `;
  return filters.find(({ keyword }) => normalized.includes(` ${keyword} `))?.keyword;
}

export function editFilter(kv: Kv, action: FilterAction, source: KeywordFilter["source"], now: number): FilterResult {
  if (action.op === "clear") {
    if (source !== "admin") return "inactive";
    kv.delete(FILTER_KEY);
    return "cleared";
  }
  const keyword = normalizeKeyword(action.keyword);
  if (!keyword) return "invalid_keyword";
  const filters = listFilters(kv, now);
  const existing = filters.find((filter) => filter.keyword === keyword);
  if (existing?.source === "admin" && source !== "admin") return "admin_owned";
  if (action.op === "remove") {
    if (!existing) return "not_found";
    kv.put(FILTER_KEY, filters.filter((filter) => filter !== existing));
    return "removed";
  }
  if (!existing && filters.length >= MAX_FILTERS) return "full";
  kv.put(FILTER_KEY, [...filters.filter((filter) => filter !== existing), {
    keyword, source, expiresAt: source === "admin" ? undefined : now + MODEL_FILTER_TTL_MS,
  }]);
  return "added";
}

export function parseFilterAction(name: "filter_add" | "filter_remove", raw: string): KeywordAction | undefined {
  try {
    const value = JSON.parse(raw) as { keyword?: unknown } | null;
    if (value && typeof value.keyword === "string" && Object.keys(value).length === 1) {
      return { op: name === "filter_add" ? "add" : "remove", keyword: value.keyword };
    }
  } catch {
    // Ignore malformed model output.
  }
}

export const FILTER_TOOLS = (["add", "remove"] as const).map((op) => ({
  type: "function",
  function: {
    name: `filter_${op}`,
    description: op === "add"
      ? "Watch a specific word or short phrase observed in the group's conversation. A future match may invite the chat model to speak."
      : "Stop watching an obsolete or noisy model-created filter. Administrator filters cannot be changed.",
    parameters: {
      type: "object", properties: { keyword: { type: "string" } }, required: ["keyword"], additionalProperties: false,
    },
  },
}));
