import { describe, expect, test } from "bun:test";
import {
  sanitizeFilename,
  sanitizeFormulaCell,
  toCsv,
  toJsonExport,
  toSpreadsheetXml,
  toTsv,
  type ExportColumn,
} from "./export";

describe("sanitizeFormulaCell", () => {
  test("prefixes ASCII formula triggers with a single quote", () => {
    expect(sanitizeFormulaCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(sanitizeFormulaCell("+1+2")).toBe("'+1+2");
    expect(sanitizeFormulaCell("-2+3")).toBe("'-2+3");
    expect(sanitizeFormulaCell("@SUM(1,1)")).toBe("'@SUM(1,1)");
    expect(sanitizeFormulaCell("\t=1")).toBe("'\t=1");
    expect(sanitizeFormulaCell("\r\n=1")).toBe("'\r\n=1");
    expect(sanitizeFormulaCell("\n=1")).toBe("'\n=1");
  });

  test("prefixes leading whitespace before formula triggers", () => {
    expect(sanitizeFormulaCell("   =CMD|' /C calc'!A0")).toBe("'   =CMD|' /C calc'!A0");
    expect(sanitizeFormulaCell(" \u00A0+cmd")).toBe("' \u00A0+cmd");
    expect(sanitizeFormulaCell("  -formula")).toBe("'  -formula");
    expect(sanitizeFormulaCell("  @hyper")).toBe("'  @hyper");
  });

  test("prefixes Unicode fullwidth formula triggers and leading spaces before them", () => {
    expect(sanitizeFormulaCell("\uFF1DSUM(A1)")).toBe("'\uFF1DSUM(A1)");
    expect(sanitizeFormulaCell("\uFF0B1+1")).toBe("'\uFF0B1+1");
    expect(sanitizeFormulaCell("\uFF0D1")).toBe("'\uFF0D1");
    expect(sanitizeFormulaCell("\uFF20SUM(1)")).toBe("'\uFF20SUM(1)");
    expect(sanitizeFormulaCell("  \uFF1DCMD|test")).toBe("'  \uFF1DCMD|test");
  });

  test("leaves safe text, positive numbers, and empty values untouched", () => {
    expect(sanitizeFormulaCell("Normal tekst æøå")).toBe("Normal tekst æøå");
    expect(sanitizeFormulaCell(42)).toBe("42");
    expect(sanitizeFormulaCell("")).toBe("");
    expect(sanitizeFormulaCell(null)).toBe("");
    expect(sanitizeFormulaCell(undefined)).toBe("");
  });
});

describe("toCsv", () => {
  interface Row {
    name: string;
    note: string;
    amount: number;
  }

  const columns: ExportColumn<Row>[] = [
    { key: "name", label: "Navn" },
    { key: "note", label: "Notat" },
    { key: "amount", label: "Beløp" },
  ];

  test("prepends UTF-8 BOM and uses semicolon delimiter by default", () => {
    const csv = toCsv([{ name: "Alfa", note: "OK", amount: 12 }], columns);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toBe("\uFEFFNavn;Notat;Beløp\r\nAlfa;OK;12\r\n");
  });

  test("applies RFC 4180 quoting and formula guard across headers and rows", () => {
    const csv = toCsv(
      [
        {
          name: 'A; "B"',
          note: "=HYPERLINK(\"http://example.com\")\nLinje 2",
          amount: -5,
        },
        {
          name: "\uFF1DCMD|calc",
          note: "  +evil",
          amount: 10,
        },
      ],
      columns,
      { bom: false }
    );

    expect(csv.startsWith("\uFEFF")).toBe(false);
    expect(csv).toContain('"A; ""B"""');
    expect(csv).toContain('"\'=HYPERLINK(""http://example.com"")\nLinje 2"');
    expect(csv).toContain("'-5");
    expect(csv).toContain("'\uFF1DCMD|calc;'  +evil;10");
  });

  test("supports custom delimiter", () => {
    const csv = toCsv([{ name: "A,B", note: "C", amount: 1 }], columns, {
      delimiter: ",",
      bom: false,
      lineEnding: "\n",
    });
    expect(csv).toBe('Navn,Notat,Beløp\n"A,B",C,1\n');
  });
});

describe("toTsv", () => {
  test("produces tab-separated lines with formula guard and stripped control breaks", () => {
    const tsv = toTsv(
      [
        { a: "linje1\nlinje2\tmed-tab", b: "=1+1", c: "\uFF0B2" },
        { a: "\t=starttab", b: "ok\r\nnext", c: "vanlig" },
      ],
      [
        { key: "a", label: "Kol A" },
        { key: "b", label: "Kol B" },
        { key: "c", label: "Kol C" },
      ]
    );

    const lines = tsv.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("Kol A\tKol B\tKol C");
    expect(lines[1]).toBe("linje1 linje2 med-tab\t'=1+1\t'\uFF0B2");
    expect(lines[2]).toBe("' =starttab\tok next\tvanlig");
  });
});

describe("toJsonExport", () => {
  test("serializes pretty JSON with exportedAt, count, and filter metadata", () => {
    const json = toJsonExport([{ id: 1, title: "Test" }], {
      title: "Aktive mål",
      exportedAt: "2026-12-16T08:00:00.000Z",
      filters: { status: "open", area: "telos" },
    });
    const parsed = JSON.parse(json);
    expect(parsed.exportedAt).toBe("2026-12-16T08:00:00.000Z");
    expect(parsed.title).toBe("Aktive mål");
    expect(parsed.filters).toEqual({ status: "open", area: "telos" });
    expect(parsed.count).toBe(1);
    expect(parsed.rows).toEqual([{ id: 1, title: "Test" }]);
  });
});

describe("toSpreadsheetXml", () => {
  test("outputs SpreadsheetML XML with String-only cells, formula guard, and stripped control chars", () => {
    const xml = toSpreadsheetXml([
      {
        name: "Data:1/2",
        columns: [
          { key: "k", label: "Nøkkel" },
          { key: "v", label: "Verdi" },
        ],
        rows: [{ k: "x\x00y\x07", v: "=CMD|'/C calc'!A0 & <tag>" }],
      },
    ]);

    expect(xml).toContain('ss:Type="String"');
    expect(xml).not.toContain("ss:Formula");
    expect(xml).not.toContain("\x00");
    expect(xml).not.toContain("\x07");
    expect(xml).toContain("&apos;=CMD|&apos;/C calc&apos;!A0 &amp; &lt;tag&gt;");
  });
});

describe("sanitizeFilename", () => {
  test("strips path separators, traversal sequences, control chars, and unsafe symbols", () => {
    expect(sanitizeFilename("../../etc/passwd", "csv")).toBe("etc-passwd.csv");
    expect(sanitizeFilename("a/b\\c:d*e?f\"g<h>i|j", ".json")).toBe("a-b-c-d-e-f-g-h-i-j.json");
    expect(sanitizeFilename("rapport\x00\x1f navn", "tsv")).toBe("rapport-navn.tsv");
    expect(sanitizeFilename("oversikt.csv", "csv")).toBe("oversikt.csv");
    expect(sanitizeFilename("///...", "xlsx")).toBe("export.xlsx");
    expect(sanitizeFilename("Mål og ønsker æøå", "csv")).toBe("Mål-og-ønsker-æøå.csv");
  });
});
