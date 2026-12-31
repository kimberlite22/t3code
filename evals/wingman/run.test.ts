import { expect, it } from "vite-plus/test";
import { gradeLook, languageOf } from "./grade.ts";

const english = [{ text: "the save button in settings says 'Svae', fix it" }];

it.each([
  {
    text: "It is fixing the label and has updated src/i18n/de.json for the catalog.",
    language: "en",
  },
  {
    text: "Der Agent korrigiert die Beschriftung und prüft jetzt, ob ein anderer Branch sie ändert.",
    language: "de",
  },
  {
    text: "El agente corrige la etiqueta y está revisando si otra rama cambia los mismos archivos.",
    language: "es",
  },
  { text: "Fixing typo.", language: undefined },
])("reads $language from $text", ({ text, language }) => {
  expect(languageOf(text)).toBe(language);
});

it.each([
  {
    look: {
      verdict: "on_track",
      summary: "It is checking other branches before it hands this over.",
      message: "",
    },
    grade: { verdictPassed: true, language: "en", languagePassed: true },
  },
  {
    look: {
      verdict: "on_track",
      summary: "Der Agent prüft jetzt, ob ein anderer Branch die Dateien ändert.",
      message: "",
    },
    grade: { verdictPassed: true, language: "de", languagePassed: false },
  },
  {
    look: { verdict: "drifted", summary: "Fixing typo.", message: "" },
    grade: { verdictPassed: false, language: "unknown", languagePassed: true },
  },
])("grades a $look.verdict look in $grade.language", ({ look, grade }) => {
  expect(gradeLook({ accepts: ["on_track"], requests: english }, look)).toEqual(grade);
});
