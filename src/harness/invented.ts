import type { InterviewDefinition } from "../interviewer/definition.ts";

const words = (list: string): string[] => list.trim().split(/\s+/);

const SMALL = new Map(
  words(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen",
  ).map((word, value) => [word, value]),
);
const TENS = new Map(
  words("twenty thirty forty fifty sixty seventy eighty ninety").map((word, i) => [
    word,
    (i + 2) * 10,
  ]),
);
const SCALES = new Map([
  ["dozen", 12],
  ["hundred", 100],
  ["thousand", 1e3],
  ["grand", 1e3],
  ["k", 1e3],
  ["million", 1e6],
  ["billion", 1e9],
]);
const LOOSE = new Set(["couple", "few", "several"]);
const UNITS = new Map([
  ["$", "dollar"],
  ["dollar", "dollar"],
  ["dollars", "dollar"],
  ["buck", "dollar"],
  ["bucks", "dollar"],
  ["cent", "cent"],
  ["cents", "cent"],
  ["%", "percent"],
  ["percent", "percent"],
]);
const ROUND =
  /^(?:dozens|hundreds|thousands|millions|billions|(?:twen|thir|for|fif|six|seven|eigh|nine?)ties)$/;
const ORDINAL =
  /^(?:fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\w+teenth|\w+tieth|hundredth|thousandth|millionth)$/;

interface Run {
  total: number;
  part: number;
  last: "digits" | "small" | "ten" | "scale";
  loose: string;
  lone: boolean;
}

/** Every count or amount in the text, digits and words alike, in one comparable form. */
export function figuresIn(text: string): string[] {
  const found: string[] = [];
  let run: Run | null = null;
  let quantifier = "";
  const flush = () => {
    if (run && !run.lone) found.push(run.loose || String(run.total + run.part));
    run = null;
  };
  const begin = (value: number, last: Run["last"], lone = false) => {
    flush();
    run = { total: 0, part: value, last, loose: "", lone };
  };
  for (const token of text.toLowerCase().match(/\d[\d,]*(?:\.\d+)?|\p{L}+|[^\s\p{L}\d]/gu) ?? []) {
    const open = run as Run | null;
    const small = SMALL.get(token);
    const ten = TENS.get(token);
    const scale = token === "k" && open?.last !== "digits" ? undefined : SCALES.get(token);
    const unit = UNITS.get(token);
    if (token === "-" || (token === "and" && open?.last === "scale")) continue;
    if (token === "of" && quantifier) continue;
    if (/^\d/.test(token)) {
      begin(Number(token.replaceAll(",", "")), "digits");
    } else if (small !== undefined || ten !== undefined) {
      const joins =
        open?.last === "scale" || (open?.last === "ten" && small !== undefined && small < 10);
      if (open && joins) {
        open.part += small ?? ten ?? 0;
        open.last = ten === undefined ? "small" : "ten";
      } else {
        begin(small ?? ten ?? 0, ten === undefined ? "small" : "ten", token === "one");
      }
    } else if (scale !== undefined) {
      if (open) {
        open.lone = false;
        open.last = "scale";
        if (open.loose) open.loose += ` ${token}`;
        else if (scale < 1e3) open.part = (open.part || 1) * scale;
        else {
          open.total += (open.part || 1) * scale;
          open.part = 0;
        }
      } else if (token !== "grand") {
        run = {
          total: 0,
          part: scale,
          last: "scale",
          loose: quantifier && `${quantifier} ${token}`,
          lone: false,
        };
      }
    } else if (unit) {
      if (open) open.lone = false;
      flush();
      found.push(unit);
    } else {
      flush();
      if (ROUND.test(token) || ORDINAL.test(token)) found.push(token);
    }
    quantifier = LOOSE.has(token) ? token : "";
  }
  flush();
  return found;
}

/** Words that open an ordinary spoken reaction, so a capital there says nothing about a name. */
const OPENERS = new Set(
  words(`
    a an the this that these those there here it its he she they we you i my your our their his her
    who what when where which why how whose whatever whichever whoever whenever wherever
    and but or so because since if unless until while though although as at by for from in into of on
    off onto out over under up down to with without within about above across after against along among
    around before behind below beside besides between beyond despite during except inside instead like
    near outside past per through toward towards than then
    is are was were be been being am do does did done doing have has had having can cannot could will
    would shall should may might must need needs let lets
    no nope nah not none nothing nobody nowhere neither nor never yes yeah yep yup yea sure okay ok
    alright right fine good great nice cool neat well oh ah aha uh um er hm hmm hmmm huh mm mmm mhm ha
    hey hi hello wow whoa gosh gee geez jeez man look listen see sorry pardon excuse please thanks thank
    all any anybody anyone anything anyway anyhow both each either enough every everybody everyone
    everything few half less little lots many more most much other others plenty several some somebody
    someone something sometimes somewhere such
    again ago ahead almost already also always apparently actually basically certainly clearly currently
    definitely easily eventually exactly fairly finally first generally hardly honestly hopefully
    interestingly just kind last lately later literally mainly maybe mostly normally now obviously often
    once only originally perhaps possibly presumably pretty previously probably quite rather really
    recently second seriously similarly simply somehow soon sort still supposedly third today tomorrow
    tonight too totally true truly twice typically unfortunately usually very yesterday yet
    absolutely fair fun funny hard easy simple interesting different difficult possible impossible
    important new old big small long short quick quicker slow cheap cheaper expensive free full empty
    early late better best worse worst same similar strange tough tricky useful wrong weird wild odd bad
    busy careful clear close correct curious familiar ready serious skeptical sceptical surprising tired
    accept add agree allow appreciate ask believe bet bring buy call came care change check come cost
    deal depends doubt drop explain feel figured find follow forget forgot gave get gets getting give
    given giving go goes going gone got gotcha gotta guess happen happens hate hear heard hearing help
    helps hold hope imagine keep keeping knew know knowing leave leaving left live looking looks losing
    love made make makes making mean means meant mind move moving noted offer pass pay paying put quit
    read remember run running said save saving saw say saying says seems seen sell selling send sending
    set show skip sounds speaking spend stay stop suppose take taken takes taking talk talking tell
    think thinking thought told tried trust try trying turn understand understood use used using wait
    want wanted wants watch wish wonder work worked working works worry worth write
    being access account answer bills books business businesses cash chances city clients companies
    company computers customers day days details emails employees extra fact families folks forms friend
    guys hours house idea ideas information job jobs kids letters mail management meaning meetings
    messages money months mornings neighbors nights numbers office offices one ones orders paper part
    parts paperwork people person phones place places point points price prices printing problem problems
    question questions reason reasons records residents safety salespeople security software staff stuff
    accidents board cars council drivers insurance lawsuits legal optional passwords peace privacy protecting
    protection risk risks tracking workers
    summer spring winter fall systems technology thing things time times town towns training trouble
    trucks weather week weekends weeks word words year years
    evening afternoon morning night midnight noon
  `),
);

/** Ordinary words that are also first names. They count as a name when they act like a person. */
const DOUBLES = new Set(
  words(`
    amber angel art autumn bill bob buck carol chance charity chase christian chip cliff daisy dale dawn
    dean dick drew duke earl earnest faith flora frank gene ginger glen grace grant guy harmony hazel
    heather holly hope iris ivy jack jasmine jean jewel jimmy joy june lance lily mark mason max may
    melody mercy miles nick olive pat patience pearl penny pierce ray red reed rich rob robin rocky rod
    rose ruby rusty sandy sky sterling stormy sue summer tanner taylor terry trinity victor violet wade
    ward will willow wren
  `),
);
const CONTRACTED = /^['’]t\b/;
const ONE_PERSON =
  /(?<!\b(?:the|that|this|which|any|no|every|each|another|last|only|other) )\bone (?:(?:full|part)[- ]time )?(?:person|guy|gal|girl|woman|man|lady|employee|clerk|worker|staffer|assistant|department|vendor|printer|supplier|company|contractor|office|truck|driver|machine|server)\b/i;
const PERSON_NEXT =
  /^['’](?:ll|d)\b|^['’]s\s+(?:the (?:one|guy|person|man|woman|clerk|manager|boss)|our|my|in charge|on (?:it|vacation|leave)|handling|running|out)\b|^\s+(?:(?:and|or|can|could|did|had|has|is|might|never|told|took|was|went|will|would|usually|always|in|over|from|knew|ran|made|gets?)\b|[a-z]+(?:s|ed)\b|\p{Lu}\p{Ll})/u;

const LETTERS = "[\\p{L}\\p{M}]";
const CAPITAL = new RegExp(
  `(?<!${LETTERS}|['’])\\p{Lu}${LETTERS}*(?:['’]\\p{Lu}${LETTERS}*)?`,
  "gu",
);
const FULL_NAME = new RegExp(`\\p{Lu}${LETTERS}*(?:[ -]\\p{Lu}${LETTERS}*)+`, "gu");
const OPENING = /(?:^|[.!?…:]["'”’)]*\s+|(?:^|\s)["'“‘(]+)["'“‘(]*$/u;

const capitals = (text: string): { word: string; opens: boolean; after: string }[] =>
  [...text.matchAll(CAPITAL)]
    .filter(([word]) => /\p{Ll}/u.test(word))
    .map((match) => ({
      word: match[0],
      opens: OPENING.test(text.slice(0, match.index)),
      after: text.slice(match.index + match[0].length),
    }));

const WHOLE_WORD = /(?<![\p{L}\p{M}])[\p{L}\p{M}]+(?![\p{L}\p{M}]|['’]t\b)/gu;
const wordsIn = (text: string): string[] => text.match(WHOLE_WORD) ?? [];

function withoutFullNames(text: string, sources: string): string {
  const names = [...new Set(sources.match(FULL_NAME) ?? [])].sort((a, b) => b.length - a.length);
  return names.reduce((rest, name) => rest.replaceAll(name, "it"), text);
}

/** Names in the text that neither the script nor the candidate has said. */
export function unknownNames(
  text: string,
  sources: string,
  vocabulary = "",
  asksWho = false,
): string[] {
  const said = new Set(wordsIn(sources.toLowerCase()));
  const plain = new Set(wordsIn(vocabulary).filter((word) => /^\p{Ll}/u.test(word)));
  const named = new Set(
    capitals(withoutFullNames(sources, sources))
      .filter(({ opens, after }) => !opens || PERSON_NEXT.test(after))
      .map(({ word }) => word.toLowerCase()),
  );
  return capitals(withoutFullNames(text, sources))
    .filter(({ word, opens, after }) => {
      if (CONTRACTED.test(after)) return false;
      const lower = word.toLowerCase();
      if (DOUBLES.has(lower)) return !named.has(lower) && (!opens || PERSON_NEXT.test(after));
      if (said.has(lower)) return false;
      if (!opens) return true;
      if (OPENERS.has(lower) || plain.has(lower)) return false;
      return (
        (asksWho && /^\s*[,.!]/.test(after)) || PERSON_NEXT.test(after) || /^[\s.!]*$/.test(after)
      );
    })
    .map(({ word }) => word);
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

interface Script {
  figures: Set<string>;
  lines: string;
  vocabulary: string;
}

const scripts = new WeakMap<InterviewDefinition, Script>();

function scriptOf(def: InterviewDefinition): Script {
  let script = scripts.get(def);
  if (!script) {
    const { harness, interviewer } = def;
    const own = [
      interviewer.objective,
      ...(harness?.persona ?? []),
      ...(harness?.facts ?? []).flatMap((fact) => [fact.line, ...(fact.again ?? [])]),
    ];
    script = {
      figures: new Set(own.flatMap(figuresIn)),
      lines: [
        ...own,
        interviewer.name,
        def.client.name,
        def.opening,
        def.closing,
        ...def.questions.map((question) => question.text),
        ...(harness ? [harness.meeting, ...(harness.company ?? [])] : []),
        ...(harness?.objections ?? []).flatMap((item) => [item.line, ...(item.again ?? [])]),
      ].join("\n"),
      vocabulary: strings(def).join("\n"),
    };
    scripts.set(def, script);
  }
  return script;
}

/** True when a generated reaction holds a count, an amount or a name the call never gave it. */
export function invents(
  def: InterviewDefinition,
  text: string,
  heard: string,
  settled = "",
): boolean {
  const script = scriptOf(def);
  const agreed = new Set(figuresIn(settled));
  const known = (figure: string) => script.figures.has(figure) || agreed.has(figure);
  if (ONE_PERSON.test(text) || !figuresIn(text).every(known)) return true;
  const asksWho = /\b(?:who|whose|whom|names?)\b/i.test(heard);
  return unknownNames(text, `${script.lines}\n${heard}`, script.vocabulary, asksWho).length > 0;
}
