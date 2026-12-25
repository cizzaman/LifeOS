import { describe, expect, test } from "bun:test";
import {
  extractNumberTokens,
  sanitizeAnswerLinks,
  verifyAnswerNumbers,
  type NumberCheckSource,
} from "./number-check";

describe("number-check (deterministic numeric, citation & link verifier)", () => {
  const sampleSources: NumberCheckSource[] = [
    {
      refId: 1,
      label: "Månedlig sammendrag",
      text: "Omsetning var 1 234 567 kr, kostnader 800 000 kr, og veksten var 12,4 % (margin ned -5,1 %).",
      href: "/finances",
    },
    {
      refId: 2,
      label: "Aktive prosjekter",
      text: "Det er 14 aktive oppgaver og 6 fullførte denne uken (gjennomsnitt 3.5 timer).",
      href: "/work",
    },
  ];

  test("verifies exact numbers, Norwegian/English decimals, thousand grouping, and rounding", () => {
    const answer =
      "Omsetningen var 1,2 mill. kr (nøyaktig 1 234 567 kr) med 12 % vekst [1] [[L1]]. " +
      "Det er 14 aktive oppgaver og snitt 3,5 timer [2] [[L2]].";

    const res = verifyAnswerNumbers(answer, sampleSources);
    expect(res.verified).toBe(true);
    expect(res.checkedCount).toBeGreaterThanOrEqual(5);
    expect(res.unverifiedNumbers).toEqual([]);
    expect(res.invalidLinks).toEqual([]);
    expect(res.invalidRefs).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.sanitizedText).toContain("[[L1]]");
    expect(res.sanitizedText).toContain("[[L2]]");
  });

  test("verifies simple derivations (sum, difference, and percentage within 1% tolerance)", () => {
    // 14 + 6 = 20, 1 234 567 - 800 000 = 434 567, 14 / 20 = 70% (or 6 / 14 = 42.86%)
    const answer =
      "Totalt er det 20 oppgaver [2], og differansen mellom omsetning og kostnader er 434 567 kr [1]. " +
      "Marginen falt med 5,1 % [1] (også skrevet −5,1 %).";

    const res = verifyAnswerNumbers(answer, sampleSources);
    expect(res.verified).toBe(true);
    expect(res.unverifiedNumbers).toEqual([]);
  });

  test("supports explicit source.numbers array and 1% tolerance boundary", () => {
    const sources: NumberCheckSource[] = [
      { refId: 1, label: "KPI", text: "Ytelsesdata", numbers: [1000, 250] },
    ];

    const withinTol = verifyAnswerNumbers("Verdi 1009 og sum 1250 [1].", sources);
    expect(withinTol.verified).toBe(true);
    expect(withinTol.unverifiedNumbers).toEqual([]);

    const outsideTol = verifyAnswerNumbers("Verdi 1050 er utenfor 1% [1].", sources);
    expect(outsideTol.verified).toBe(false);
    expect(outsideTol.unverifiedNumbers).toContain("1050");
  });

  test("flags fabricated or mismatched numbers and wrong explicit signs", () => {
    const answer =
      "Omsetningen var 9 999 999 kr og marginen steg med +5,1 % med 77 nye prosjekter [1].";

    const res = verifyAnswerNumbers(answer, sampleSources);
    expect(res.verified).toBe(false);
    expect(res.unverifiedNumbers).toContain("9 999 999 kr");
    expect(res.unverifiedNumbers).toContain("+5,1 %");
    expect(res.unverifiedNumbers).toContain("77");
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  test("removes and flags unknown [[L99]] links while keeping registered [[L1]]", () => {
    const answer =
      "Se oversikten i [[L1]] og den oppdiktede kilden [[L99]] samt ukjent referanse [9].";

    const res = verifyAnswerNumbers(answer, sampleSources, { knownLinks: ["L1", "L2"] });
    expect(res.verified).toBe(false);
    expect(res.invalidLinks).toEqual(["L99"]);
    expect(res.invalidRefs).toEqual([9]);
    expect(res.sanitizedText).toContain("[[L1]]");
    expect(res.sanitizedText).not.toContain("[[L99]]");
    expect(res.warnings.some((w) => w.includes("[[L99]]"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("[9]"))).toBe(true);
  });

  test("exempts dates, standalone years, times, list markers, ordinals, and code IDs", () => {
    const answer = [
      "Rapport for 2026 (oppdatert 2026-10-15 og 15.10.2026, 15. oktober kl. 09:30):",
      "1. Første punkt gjelder 1. kvartal og krav F-081 (SHA-256).",
      "2) Andre punkt gjelder 14 aktive oppgaver [2] [[L2]].",
    ].join("\n");

    const tokens = extractNumberTokens(answer);
    expect(tokens.map((t) => t.raw)).toEqual(["14"]);

    const res = verifyAnswerNumbers(answer, sampleSources);
    expect(res.verified).toBe(true);
    expect(res.checkedCount).toBe(1);
    expect(res.unverifiedNumbers).toEqual([]);
  });

  test("sanitizeAnswerLinks cleans spacing around removed unknown markers", () => {
    const cleaned = sanitizeAnswerLinks("Les mer i [[L1]] og [[L42]] i dag.", ["L1"]);
    expect(cleaned.valid).toEqual(["L1"]);
    expect(cleaned.removed).toEqual(["L42"]);
    expect(cleaned.text).toBe("Les mer i [[L1]] og i dag.");
  });
});
