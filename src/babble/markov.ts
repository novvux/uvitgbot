export const BABBLE_WORD_LIMIT = 40;
export const BABBLE_TEXT_LIMIT = 600;
export const BABBLE_WARMUP = 16;
export const BABBLE_RECENT_REPLIES = 48;
export const MAX_CONTEXTS = 4096;
export const MAX_TRANSITIONS = 12_288;
export const MAX_TRAINING_FINGERPRINTS = 8192;

const MAX_START_CHOICES = 128;
const MAX_CHOICES = 16;
const COPY_CHANCE = 0.05;
const ATTEMPTS = 12;
const BOUNDARY = ""; // Empty context starts a sentence; an empty next word ends it.
const RUSSIAN_WORD = /^[а-яё]+(?:-[а-яё]+)?$/u;

export type BabbleModel = {
  examples: number;
  transitions: Map<string, Map<string, number>>;
  // These fields are absent in older persisted models.
  trainingFingerprints?: Set<number>;
  transitionCount?: number;
};

export function emptyBabbleModel(): BabbleModel {
  return { examples: 0, transitions: new Map(), trainingFingerprints: new Set(), transitionCount: 0 };
}

/** Accept one-line Russian sentences; reject digits, URLs, and mentions. */
export function trainingWords(text: string): string[] | undefined {
  if (text.length > BABBLE_TEXT_LIMIT || /[\r\n]/u.test(text)) return;
  const words = text.trim().toLowerCase().replace(/[.!?…]+$/u, "").split(/[ \t]+/u);
  if (words.length > BABBLE_WORD_LIMIT) return;
  if (!words.every((word, i) => word.length <= 24 && RUSSIAN_WORD.test(
    i < words.length - 1 ? word.replace(/,$/u, "") : word,
  ))) return;
  return words;
}

function context(words: string[], i: number): string {
  if (i === 0) return BOUNDARY;
  return i === 1 ? words[0] : `${words[i - 2]} ${words[i - 1]}`;
}

export function trainBabble(model: BabbleModel, words: string[]): void {
  const { transitions } = model;
  let count = model.transitionCount;
  if (count === undefined) {
    count = 0;
    for (const choices of transitions.values()) count += choices.size;
  }
  for (let i = 0; i <= words.length; i++) {
    const key = context(words, i);
    const next = words[i] ?? BOUNDARY;
    const choices = transitions.get(key) ?? new Map<string, number>();
    const weight = choices.get(next) ?? 0;
    const limit = key === BOUNDARY ? MAX_START_CHOICES : MAX_CHOICES;
    if (weight === 0) {
      if (choices.size < limit) count++;
      else choices.delete(choices.keys().next().value!);
    }
    // Recent choices and contexts are kept so the model adapts at its size cap.
    choices.delete(next);
    choices.set(next, Math.min(weight + 1, 64));
    transitions.delete(key);
    transitions.set(key, choices);
  }
  // Bound total edges too: many contexts with full branches can otherwise make
  // the serialized value too large to rewrite on each training message.
  for (const [key, choices] of transitions) {
    if (transitions.size <= MAX_CONTEXTS && count <= MAX_TRANSITIONS) break;
    if (key === BOUNDARY) continue;
    transitions.delete(key);
    count -= choices.size;
  }
  model.transitionCount = count;
  const seen = model.trainingFingerprints ??= new Set();
  const key = fingerprint(words.join(" "));
  seen.delete(key);
  seen.add(key);
  if (seen.size > MAX_TRAINING_FINGERPRINTS) seen.delete(seen.values().next().value!);
  model.examples = Math.min(model.examples + 1, BABBLE_WARMUP);
}

const QUESTION_FILLER = new Set([
  "что", "кто", "как", "где", "куда", "откуда", "почему", "зачем", "когда", "который",
  "какой", "какая", "какие", "какое", "сколько", "можно", "может", "будет", "будут",
  "это", "этот", "все", "вот", "для", "или", "так", "есть", "про", "тебе", "тоже",
]);

function topicWord(word: string): string {
  return word.replace(/,$/u, "").replace(/ё/gu, "е");
}

function nextContext(key: string, word: string): string {
  return key ? `${key.slice(key.indexOf(" ") + 1)} ${word}` : word;
}

/** Find how many steps each context is from a question word, working backwards through the model. */
function topicDistances(model: BabbleModel, question: string): Map<string, number> | undefined {
  const words = question.slice(0, BABBLE_TEXT_LIMIT).toLowerCase().match(/[а-яё]+(?:-[а-яё]+)?/gu) ?? [];
  const topics = new Set(words.map(topicWord).filter((word) => word.length >= 3 && !QUESTION_FILLER.has(word)));
  if (!topics.size) return;
  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const key of model.transitions.keys()) {
    if (topics.has(topicWord(key.slice(key.indexOf(" ") + 1)))) {
      distance.set(key, 0);
      queue.push(key);
    }
  }
  if (!queue.length) return;

  const parents = new Map<string, string[]>();
  for (const [key, choices] of model.transitions) {
    for (const word of choices.keys()) {
      if (word === BOUNDARY) continue;
      const target = nextContext(key, word);
      if (!model.transitions.has(target)) continue;
      const previous = parents.get(target);
      if (previous) previous.push(key);
      else parents.set(target, [key]);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i];
    const steps = distance.get(key)! + 1;
    for (const parent of parents.get(key) ?? []) {
      if (distance.has(parent)) continue;
      distance.set(parent, steps);
      queue.push(parent);
    }
  }
  if ((distance.get(BOUNDARY) ?? Infinity) <= BABBLE_WORD_LIMIT) return distance;
}

function weightedWord(
  choices: Map<string, number>, random: () => number, allowed?: (word: string) => boolean,
): string | undefined {
  let total = 0;
  for (const [word, weight] of choices) if (!allowed || allowed(word)) total += weight;
  let draw = random() * total;
  for (const [word, weight] of choices) {
    if (allowed && !allowed(word)) continue;
    if (draw < weight) return word;
    draw -= weight;
  }
}

export function learnedBabble(
  model: BabbleModel, random = Math.random, question = "", accept: (text: string) => boolean = () => true,
): string | undefined {
  if (model.examples < BABBLE_WARMUP) return;
  const routes = question ? topicDistances(model, question) : undefined;
  let possibleCopy: string | undefined;
  // Try topic-guided walks first, then untargeted walks in the same chain.
  for (let attempt = 0; attempt < (routes ? 2 * ATTEMPTS : ATTEMPTS); attempt++) {
    const words: string[] = [];
    let seekingTopic = !!routes && attempt < ATTEMPTS;
    let branched = false;
    for (let i = 0; i <= BABBLE_WORD_LIMIT; i++) {
      const key = context(words, i);
      const choices = model.transitions.get(key);
      if (!choices) break;
      const steps = seekingTopic ? routes?.get(key) ?? 0 : 0;
      if (steps === 0) seekingTopic = false;
      const next = weightedWord(choices, random, steps > 0
        ? (word) => word !== BOUNDARY && routes?.get(nextContext(key, word)) === steps - 1
        : undefined);
      if (next === undefined) break;
      // A deterministic continuation may be a replay even before copy tracking was added.
      if (i > 0 && choices.size > 1) branched = true;
      if (next === BOUNDARY) {
        if (i > 0) {
          const text = words.join(" ");
          const sentence = `${text[0].toUpperCase()}${text.slice(1)}.`;
          if (accept(sentence)) {
            if (branched && !model.trainingFingerprints?.has(fingerprint(sentence))) return sentence;
            possibleCopy ??= sentence;
          }
        }
        break;
      }
      // The final lookup requires a real ending, not truncation.
      if (i === BABBLE_WORD_LIMIT) break;
      words.push(next);
    }
  }
  if (possibleCopy && random() < COPY_CHANCE) return possibleCopy;
}

export function fingerprint(text: string): number {
  // Keep repeat checks, not copies of training messages or replies.
  let hash = 0x811c9dc5;
  const normalized = text.toLowerCase().replace(/[.!?,…]/gu, "").replace(/\s+/gu, " ").trim();
  for (const char of normalized) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return hash >>> 0;
}
