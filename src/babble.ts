export const BABBLE_WORD_LIMIT = 16;
export const BABBLE_SAMPLE_EVERY = 4;
export const BABBLE_WARMUP = 16;
export const BABBLE_QUESTION_LIMIT = 220;
export const BABBLE_RECENT_REPLIES = 24;

const RECENT_NONSENSE = 3;
const MIN_WORDS = 4;
const MAX_CONTEXTS = 512;
const BOUNDARY = ""; // Empty context starts a sentence; an empty next word ends it.
const RUSSIAN_WORD = /^[а-яё]+(?:-[а-яё]+)?$/u;

export type BabbleModel = {
  examples: number;
  transitions: Map<string, Map<string, number>>;
};

export function emptyBabbleModel(): BabbleModel {
  return { examples: 0, transitions: new Map() };
}

/** Accept short, one-line Russian sentences; reject digits, URLs, and mentions. */
export function trainingWords(text: string): string[] | undefined {
  if (text.length > 220 || /[\r\n]/u.test(text)) return;
  const words = text.trim().toLowerCase().replace(/[.!?…]+$/u, "").split(/[ \t]+/u);
  if (words.length < MIN_WORDS || words.length > BABBLE_WORD_LIMIT) return;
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
  for (let i = 0; i <= words.length; i++) {
    const key = context(words, i);
    const next = words[i] ?? BOUNDARY;
    const choices = transitions.get(key) ?? new Map<string, number>();
    const weight = choices.get(next) ?? 0;
    const limit = key === BOUNDARY ? 32 : 8;
    if (weight === 0 && choices.size >= limit) {
      const oldest = choices.keys().next();
      if (!oldest.done) choices.delete(oldest.value);
    }
    // Keep recently seen choices and contexts so the model can adapt at its size cap.
    choices.delete(next);
    choices.set(next, Math.min(weight + 1, 64));
    transitions.delete(key);
    transitions.set(key, choices);
  }
  for (const key of transitions.keys()) {
    if (transitions.size <= MAX_CONTEXTS) break;
    if (key !== BOUNDARY) transitions.delete(key);
  }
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
function topicDistances(model: BabbleModel, question: string): Map<string, number> {
  const words = question.slice(0, BABBLE_QUESTION_LIMIT).toLowerCase().match(/[а-яё]+(?:-[а-яё]+)?/gu) ?? [];
  const topics = new Set(words.map(topicWord).filter((word) => word.length >= 3 && !QUESTION_FILLER.has(word)));
  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const key of model.transitions.keys()) {
    if (topics.has(topicWord(key.slice(key.indexOf(" ") + 1)))) {
      distance.set(key, 0);
      queue.push(key);
    }
  }
  if (!queue.length) return distance;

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
  return distance;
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
  if (routes && (routes.get(BOUNDARY) ?? Infinity) > BABBLE_WORD_LIMIT) return;
  for (let attempt = 0; attempt < (routes ? 6 : 3); attempt++) {
    const words: string[] = [];
    let seekingTopic = routes !== undefined;
    // The final lookup requires a real sentence ending, not truncation.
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
      if (next === BOUNDARY) {
        if (i >= MIN_WORDS) {
          const text = words.join(" ");
          const sentence = `${text[0].toUpperCase()}${text.slice(1)}.`;
          if (accept(sentence)) return sentence;
        }
        break;
      }
      if (i === BABBLE_WORD_LIMIT) break;
      words.push(next);
    }
  }
}

const ACTORS = [
  "картонный кит", "дежурная улитка", "запотевшее эхо", "инспектор луж",
  "квантовая табуретка", "комитет носков", "пельмень в каске", "сонный гром",
  "треугольная тень", "филиал луны", "бухгалтерский мох", "карманная гроза",
  "беглый будильник", "говорящая пыль", "космический кондуктор", "синий холодец",
];
const VERBS = [
  ["маринует", "мариновать"], ["взвешивает", "взвешивать"], ["архивирует", "архивировать"],
  ["репетирует", "репетировать"], ["конфискует", "конфисковать"], ["переиздаёт", "переиздавать"],
  ["обнюхивает", "обнюхивать"], ["размагничивает", "размагничивать"],
  ["расчёсывает", "расчёсывать"], ["пересчитывает", "пересчитывать"],
  ["полирует", "полировать"], ["замораживает", "замораживать"],
] as const;
const OBJECTS = [
  "запасное вчера", "сертификат невесомости", "половину радуги", "ошибку варенья",
  "третий угол луны", "недоваренное будущее", "последний писк молчания", "хруст тумана",
  "квитанцию за шёпот", "соскоб заката", "круглый вторник", "рассаду сомнений",
  "гравитацию в халате", "порцию вечности", "инструкцию к ветру", "морозный полдень",
  "запасной горизонт", "комок азбуки", "шахматный суп", "дрожжи космоса",
  "билет в никуда", "чужой понедельник", "крошки эха", "диплом случайности",
  "пластиковый рассвет", "выкройку грозы", "налог на взгляд", "солёную параллель",
  "вакуум без упаковки", "семена сквозняка", "обратную сторону среды", "ритм сковородки",
];
const PLACES = [
  "на дне чайника", "за кулисами погоды", "под ковром интернета", "на собрании туманов",
  "между двумя северными полюсами", "в кладовке грозы", "у выхода из четверга", "в очереди за эхом",
];
const CLAUSES = [
  "чай сбежит на орбиту", "пятница сменит профессию", "снег закипит от стыда",
  "октябрь потеряет крышку", "компот сдаст экзамен", "сквозняк получит паспорт",
  "луна переедет в буфет", "у времени сядут батарейки", "деревья станут наречиями",
];
const BACKGROUNDS = [
  "не различает верх и обед", "буксует в словаре", "дежурит на краю миски",
  "делит тишину на дольки", "запрашивает орбиту по талону", "надувает запасной полюс",
];

const PARTS = {
  actor: ACTORS, verb: VERBS, object: OBJECTS, place: PLACES, clause: CLAUSES, background: BACKGROUNDS,
};
type Part = keyof typeof PARTS;
type PickPart = <K extends Part>(key: K) => (typeof PARTS)[K][number];
const SHAPES: readonly ((pick: PickPart) => string)[] = [
  (pick) => `${pick("place")} ${pick("actor")} ${pick("verb")[0]} {}.`,
  (pick) => `Если ${pick("actor")} ${pick("verb")[0]} {}, ${pick("clause")}.`,
  (pick) => `Почему ${pick("actor")} ${pick("verb")[0]} {} ${pick("place")}?`,
  (pick) => `Срочно ${pick("verb")[1]} {}, иначе ${pick("clause")}!`,
  (pick) => `Не ${pick("verb")[1]} {}, пока ${pick("actor")} ${pick("background")}.`,
  (pick) => `Согласно протоколу тишины, ${pick("actor")} ${pick("verb")[0]} {} по частям.`,
  (pick) => `Внимание, ${pick("actor")} уже ${pick("verb")[0]} {}, а ${pick("clause")}.`,
  (pick) => `Зачем ${pick("verb")[1]} {}, если ${pick("actor")} ${pick("background")}?`,
  (pick) => `${pick("place")} принято ${pick("verb")[1]} {}, не дожидаясь среды.`,
];

// Answer patterns use separate IDs so persisted history for the original shapes still works.
const ANSWER_SHAPES: typeof SHAPES = [
  (pick) => `${pick("actor")} ${pick("verb")[0]} {}.`,
  (pick) => `${pick("place")} ${pick("actor")} ${pick("verb")[0]} {}.`,
  (pick) => `${pick("actor")} ${pick("verb")[0]} {} ${pick("place")}.`,
  (pick) => `${pick("actor")} ${pick("verb")[0]} {}, а ${pick("clause")}.`,
];

function answerLead(question: string): string {
  const first = /^(?:а\s+)?([а-яё]+)/iu.exec(question)?.[1]?.toLowerCase();
  switch (first) {
    case "почему":
    case "зачем": return "потому что ";
    case "где": return "там, где ";
    case "куда": return "туда, где ";
    case "когда": return "когда ";
    default: return "похоже, ";
  }
}

type PartIndices = Partial<Record<Part, number>>;
export type BabbleMemory = { fingerprint: number; shape?: number; parts?: PartIndices };
type BabbleReply = { text: string; memory: BabbleMemory };

function fingerprint(text: string): number {
  // Store a compact repeat check, not a copy of each generated message.
  let hash = 0x811c9dc5;
  const normalized = text.toLowerCase().replace(/[.!?,…]/gu, "").replace(/\s+/gu, " ").trim();
  for (const char of normalized) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  }
  return hash >>> 0;
}

export function chooseBabble(
  recent: readonly BabbleMemory[], model?: BabbleModel, random = Math.random, question = "",
): BabbleReply {
  const fingerprints = new Set(recent.map((entry) => entry.fingerprint));
  if (question) fingerprints.add(fingerprint(question));
  if (model) {
    const text = learnedBabble(model, random, question, (candidate) => !fingerprints.has(fingerprint(candidate)));
    if (text) return { text, memory: { fingerprint: fingerprint(text) } };
  }

  const last = recent.filter(({ shape }) => shape !== undefined).slice(-RECENT_NONSENSE);
  const available = (size: number, indexOf: (entry: BabbleMemory) => number | undefined) =>
    Array.from({ length: size }, (_, i) => i).filter((i) => !last.some((entry) => indexOf(entry) === i));
  const draw = (options: number[]) => options[Math.floor(random() * options.length)];
  const parts: PartIndices = {};
  const pick: PickPart = (key) => {
    const options = PARTS[key];
    const index = draw(available(options.length, (entry) => entry.parts?.[key]));
    parts[key] = index;
    return options[index];
  };
  const patterns = question ? ANSWER_SHAPES : SHAPES;
  const offset = question ? SHAPES.length : 0;
  const index = draw(available(patterns.length, (entry) => entry.shape === undefined ? undefined : entry.shape - offset));
  const shape = offset + index;
  const template = (question ? answerLead(question) : "") + patterns[index](pick);
  const objects = available(OBJECTS.length, (entry) => entry.parts?.object);
  const start = Math.floor(random() * objects.length);
  const render = (object: number): BabbleReply => {
    const line = template.replace("{}", OBJECTS[object]);
    const text = `${line[0].toUpperCase()}${line.slice(1)}`;
    return { text, memory: { fingerprint: fingerprint(text), shape, parts: { ...parts, object } } };
  };
  // More objects than remembered replies: rotate the object rather than retry the same random draw.
  for (let i = 0; i < objects.length; i++) {
    const reply = render(objects[(start + i) % objects.length]);
    if (!fingerprints.has(reply.memory.fingerprint)) return reply;
  }
  return render(objects[start]);
}

export function starterBabble(random = Math.random, question = ""): string {
  return chooseBabble([], undefined, random, question).text;
}
