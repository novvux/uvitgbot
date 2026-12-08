import { PRIVATE_TEXT, scrub } from "./thread.ts";

const FILTER_KEY = "babble:filters:v1";
const MAX_FILTERS = 12;
export const MAX_FILTER_CONTEXT_LENGTH = 160;

type Kv = DurableObjectStorage["kv"];
export type FilterMatch = { keyword: string; context?: string };
export type KeywordFilter = FilterMatch & { source: "admin" | "reader" | "chat" };
export type FilterTrigger = FilterMatch & { revision: number };
export type FilterOutcome = "checking" | "skipped" | "sent" | "inference_failed" | "delivery_failed" | "suppressed";
export type KeywordAction = { op: "add"; keyword: string; context?: string } | { op: "remove"; keyword: string };
export type FilterAction = KeywordAction | { op: "clear" };
export type FilterResult = "added" | "removed" | "cleared" | "not_found" | "invalid_keyword" | "invalid_context" | "full" | "admin_owned" | "other_model_owned" | "triggering_filter" | "inactive" | "not_observed";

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
  return words(text).join(" ").includes(keyword);
}

export function listFilters(kv: Kv, now: number): KeywordFilter[] {
  const saved = kv.get<(KeywordFilter & { expiresAt?: number })[]>(FILTER_KEY) ?? [];
  if (!saved.some(({ expiresAt }) => expiresAt !== undefined)) return saved;
  // Upgrade active filters in place without bringing already expired watches back.
  const active = saved.flatMap(({ expiresAt, ...filter }) => expiresAt === undefined || expiresAt > now ? [filter] : []);
  kv.put(FILTER_KEY, active);
  return active;
}

export function findMatchingFilter(filters: readonly KeywordFilter[], text: string): KeywordFilter | undefined {
  if (!filters.length) return;
  const normalized = words(text).join(" ");
  return filters.find(({ keyword }) => normalized.includes(keyword));
}

export function matchFilter(kv: Kv, text: string, now: number): KeywordFilter | undefined {
  return findMatchingFilter(listFilters(kv, now), text);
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
  if (existing && source !== "admin" && existing.source !== source) {
    return existing.source === "admin" ? "admin_owned" : "other_model_owned";
  }
  if (action.op === "remove") {
    if (!existing) return "not_found";
    kv.put(FILTER_KEY, filters.filter((filter) => filter !== existing));
    return "removed";
  }
  const context = action.context === undefined ? existing?.context : scrub(action.context) || undefined;
  if (context && (context.length > MAX_FILTER_CONTEXT_LENGTH || PRIVATE_TEXT.test(context) || context.includes("@"))) return "invalid_context";
  if (existing?.source === source && existing.context === context) return "added";
  if (!existing && filters.length >= MAX_FILTERS) return "full";
  const rule: KeywordFilter = { keyword, source, ...(context ? { context } : {}) };
  kv.put(FILTER_KEY, existing ? filters.map((filter) => filter === existing ? rule : filter) : [...filters, rule]);
  return "added";
}

export function parseFilterAction(name: "filter_add" | "filter_remove", raw: string): KeywordAction | undefined {
  try {
    const value = JSON.parse(raw) as { keyword?: unknown; context?: unknown } | null;
    if (!value || typeof value.keyword !== "string") return;
    const keys = Object.keys(value);
    if (name === "filter_remove" && keys.length === 1) return { op: "remove", keyword: value.keyword };
    if (name === "filter_add" && keys.every((key) => key === "keyword" || key === "context") &&
        (value.context === undefined || typeof value.context === "string")) {
      return { op: "add", keyword: value.keyword, context: value.context };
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
      ? "Watch a specific substring observed in the group's conversation. A future match, even inside a word, may invite the chat model to speak."
      : "Stop watching an obsolete filter that you created. Do not remove a filter just because you would skip one match.",
    parameters: {
      type: "object",
      properties: {
        keyword: { type: "string" },
        ...(op === "add" ? { context: { type: "string", maxLength: MAX_FILTER_CONTEXT_LENGTH,
          description: "Optional topic or condition that makes a future match relevant. Don't include personal details, links, or copied messages." } } : {}),
      },
      required: ["keyword"], additionalProperties: false,
    },
  },
}));
