import type { WingmanVerdict } from "@t3tools/contracts/wingman";

// Short words that are common in one of these languages and rare in the others. Wingman writes a
// sentence or two, so a few of them settle it. Text in a language not listed reads as unknown.
const LANGUAGES = Object.entries({
  en: "the and is are was to of it its that this with for not has have been what which you from but on at by be now",
  de: "der die das und ist nicht ein eine einen mit zu auf den dem sich wird hat noch auch für von sie wir ich aber oder sind jetzt",
  es: "el los las y está están que en un una con por para del se lo pero como sus más al es ha",
  fr: "le les et est une des du pas avec pour qui dans sur elle ce au aux sont mais",
  pt: "os não um uma com da dos em mas ao é são",
  it: "il gli è non per che della delle sono ma anche nel alla",
}).map(([language, words]) => ({ language, known: new Set(words.split(" ")) }));

/** The language with the most of its words in `text`, or undefined when none or a tie. */
export function languageOf(text: string): string | undefined {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const scores = LANGUAGES.map(({ language, known }) => ({
    language,
    hits: words.filter((word) => known.has(word)).length,
  }));
  const [first, second] = scores.toSorted((left, right) => right.hits - left.hits);
  return first !== undefined && first.hits > (second?.hits ?? 0) ? first.language : undefined;
}

export interface WingmanGrade {
  readonly verdictPassed: boolean;
  /** The language Wingman wrote in, or "unknown" when its words do not tell. */
  readonly language: string;
  /** False only when both languages are known and differ. */
  readonly languagePassed: boolean;
}

/** Whether a look got the verdict right and wrote its summary and message in the user's language. */
export function gradeLook(
  fixture: {
    readonly accepts: ReadonlyArray<WingmanVerdict>;
    readonly requests: ReadonlyArray<{ readonly text: string }>;
  },
  look: { readonly verdict: string; readonly summary: string; readonly message: string },
): WingmanGrade {
  const expected = languageOf(fixture.requests.map(({ text }) => text).join("\n"));
  const language = languageOf(`${look.summary}\n${look.message}`);
  return {
    verdictPassed: fixture.accepts.some((verdict) => verdict === look.verdict),
    language: language ?? "unknown",
    languagePassed: expected === undefined || language === undefined || language === expected,
  };
}
