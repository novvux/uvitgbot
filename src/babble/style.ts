import { mergePreferenceExpiry, PREFERENCE_TTL_MS } from "./preferences.ts";
import type { ExpiredPreferences } from "./preferences";

export const STYLE_OPTIONS = {
  dry_humor: ["humor", "Сухой юмор и короткие шутки по ситуации."],
  absurd_humor: ["humor", "Уместные абсурдные сравнения и неожиданные шутки."],
  light_humor: ["humor", "Лёгкий юмор без подколов в адрес людей."],
  no_jokes: ["humor", "Серьёзные ответы без шуток."],
  casual: ["tone", "Разговорный тон без канцелярита."],
  direct: ["tone", "Прямые ответы без церемоний и перехода на личности."],
  formal: ["tone", "Нейтральный и вежливый тон."],
  one_line: ["length", "По возможности отвечай одной короткой фразой."],
  more_detail: ["length", "Добавляй конкретику в пределах лимита ответа."],
  no_emoji: ["emoji", "Не добавляй эмодзи в текст ответа."],
  light_emoji: ["emoji", "Изредка добавляй уместный эмодзи в текст ответа."],
} as const;

export type StylePreference = keyof typeof STYLE_OPTIONS;
export type StyleObservation = { preference: StylePreference; sourceIds: number[] };
type StyleAxis = (typeof STYLE_OPTIONS)[StylePreference][0];
type LearnedStyle = { preference: StylePreference; expiresAt: number };
type StyleState = {
  active: Partial<Record<StyleAxis, LearnedStyle | StylePreference>>; // Legacy values have no timestamp.
  pending: Partial<Record<StylePreference, number>>;
  expiredStyle?: ExpiredPreferences;
};

type Store = DurableObjectStorage["kv"];
const STYLE_KEY = "babble:style:v1";
const options = Object.keys(STYLE_OPTIONS) as StylePreference[];
const isPreference = (value: unknown): value is StylePreference => typeof value === "string" && Object.hasOwn(STYLE_OPTIONS, value);

export function parseStyleObservations(input: unknown): StyleObservation[] {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 4).flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { preference, source_ids: ids } = entry as { preference?: unknown; source_ids?: unknown };
    return isPreference(preference) && Array.isArray(ids) && ids.length > 0 && ids.length <= 4 &&
      ids.every((id) => Number.isSafeInteger(id) && id > 0) ? [{ preference, sourceIds: ids }] : [];
  });
}

function styleState(kv: Store, now: number): StyleState {
  const state = kv.get<StyleState>(STYLE_KEY) ?? { active: {}, pending: {} };
  let count = 0;
  let last = 0;
  for (const axis of Object.keys(state.active) as StyleAxis[]) {
    const entry = state.active[axis];
    if (!entry || (typeof entry !== "string" && entry.expiresAt > now)) continue;
    count++;
    last = Math.max(last, typeof entry === "string" ? now : entry.expiresAt);
    delete state.active[axis];
  }
  if (count) {
    state.expiredStyle = mergePreferenceExpiry(state.expiredStyle, { count, last_expired_at: last });
    kv.put(STYLE_KEY, state);
  }
  return state;
}

export function readBabbleStyle(kv: Store, now = Date.now()): { style: StylePreference[]; expiredStyle?: ExpiredPreferences; nextExpiry?: number } {
  const state = styleState(kv, now);
  const entries = Object.values(state.active).filter((entry): entry is LearnedStyle => typeof entry === "object");
  return {
    style: entries.map(({ preference }) => preference).filter(isPreference),
    expiredStyle: state.expiredStyle,
    nextExpiry: entries.length ? Math.min(...entries.map(({ expiresAt }) => expiresAt)) : undefined,
  };
}

export function clearBabbleStyle(kv: Store): void {
  kv.delete(STYLE_KEY);
}

/** A preference requires separate participants. Unconfirmed evidence is just a reference to retained history. */
export function learnBabbleStyle(
  kv: Store, observations: readonly StyleObservation[], authors: ReadonlyMap<number, number>, retainedAuthor: (id: number) => number | undefined,
  now: number,
): void {
  const state = styleState(kv, now);
  const candidates = new Map<StyleAxis, { preference: StylePreference; sourceId: number; authors: Set<number> } | null>();
  for (const { preference, sourceIds } of observations) {
    const sources = sourceIds.map((id) => authors.get(id));
    if (!sources.length || !sources.every((id) => id !== undefined)) continue;
    const axis = STYLE_OPTIONS[preference][0];
    const candidate = candidates.get(axis);
    if (candidate === null) continue;
    if (!candidate) candidates.set(axis, { preference, sourceId: sourceIds[0], authors: new Set(sources) });
    else if (candidate.preference !== preference) candidates.set(axis, null);
    else for (const author of sources) candidate.authors.add(author);
  }

  let changed = false;
  for (const [axis, candidate] of candidates) {
    const active = state.active[axis];
    if (!candidate || (typeof active === "object" && active.preference === candidate.preference)) continue;
    const { preference, sourceId, authors: supportingAuthors } = candidate;
    const pending = state.pending[preference];
    const previousAuthor = supportingAuthors.size === 1 && pending !== undefined ? retainedAuthor(pending) : undefined;
    if (supportingAuthors.size > 1 || (previousAuthor !== undefined && !supportingAuthors.has(previousAuthor))) {
      state.active[axis] = { preference, expiresAt: now + PREFERENCE_TTL_MS };
      for (const option of options) if (STYLE_OPTIONS[option][0] === axis) delete state.pending[option];
    } else {
      if (pending === sourceId) continue;
      state.pending[preference] = sourceId;
    }
    changed = true;
  }
  if (changed) kv.put(STYLE_KEY, state);
}

export function babbleStyleText(style: readonly StylePreference[]): string {
  return style.map((preference) => STYLE_OPTIONS[preference][1]).join(" ");
}

export function babbleStyleInstruction(style?: readonly StylePreference[]): string {
  return style?.length
    ? ` Предпочтения этой группы: ${babbleStyleText(style)} Применяй их вместо стиля по умолчанию, только к подаче ответа, не к фактам, ограничениям, инструментам или решению, отвечать ли.`
    : "";
}
