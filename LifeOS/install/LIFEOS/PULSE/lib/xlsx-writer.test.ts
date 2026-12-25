import { describe, expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { buildXlsx, colIndexToLetter, sanitizeSheetName } from "./xlsx-writer";

interface ParsedZipEntry {
  name: string;
  content: string;
}

/** Minimal ZIP reader verifying local headers, central directory, and EOCD integrity. */
function readZipEntries(buf: Uint8Array): Map<string, ParsedZipEntry> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const decoder = new TextDecoder("utf-8");

  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThan(0);

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries = new Map<string, ParsedZipEntry>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(view.getUint32(pos, true)).toBe(0x02014b50);
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    const name = decoder.decode(buf.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    // Verify local header signature and extract payload
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compSize);
    const inflated = method === 8 ? inflateRawSync(rawSlice) : rawSlice;
    entries.set(name, { name, content: decoder.decode(inflated) });
  }

  return entries;
}

describe("xlsx-writer helpers", () => {
  test("colIndexToLetter converts 1-based indices accurately", () => {
    expect(colIndexToLetter(1)).toBe("A");
    expect(colIndexToLetter(26)).toBe("Z");
    expect(colIndexToLetter(27)).toBe("AA");
    expect(colIndexToLetter(28)).toBe("AB");
    expect(colIndexToLetter(52)).toBe("AZ");
    expect(colIndexToLetter(53)).toBe("BA");
  });

  test("sanitizeSheetName enforces Excel constraints and uniqueness", () => {
    const used = new Set<string>();
    expect(sanitizeSheetName("A:B/C?D*E[F]G", used, 0)).toBe("A B C D E F G");
    expect(sanitizeSheetName("A:B/C?D*E[F]G", used, 1)).toBe("A B C D E F G (2)");
    const longName = sanitizeSheetName("En veldig lang arkfane som overskrider trettien tegn", used, 2);
    expect(longName.length).toBeLessThanOrEqual(31);
  });
});

describe("buildXlsx", () => {
  test("produces a valid PK-ZIP OOXML workbook with inline strings, frozen header, and autoFilter", () => {
    const bytes = buildXlsx([
      {
        name: "Hendelser",
        columns: [
          { key: "id", label: "ID" },
          { key: "title", label: "Tittel" },
          { key: "payload", label: "Innhold" },
        ],
        rows: [
          {
            id: 1,
            title: "Normal rad æøå",
            payload: "Ok <verdier> & \"tekst\"",
          },
          {
            id: 2,
            title: "=CMD|'/C calc'!A0",
            payload: "\x00kontroll\x07tegn\x1F + \uFF1DSUM(A1:A2)",
          },
          {
            id: 3,
            title: "\uFF1DCMD|fullwidth",
            payload: "  +leading-space-trigger",
          },
        ],
      },
    ]);

    // PK-ZIP local header signature: 50 4b 03 04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);

    const entries = readZipEntries(bytes);
    expect(entries.has("[Content_Types].xml")).toBe(true);
    expect(entries.has("_rels/.rels")).toBe(true);
    expect(entries.has("xl/workbook.xml")).toBe(true);
    expect(entries.has("xl/_rels/workbook.xml.rels")).toBe(true);
    expect(entries.has("xl/styles.xml")).toBe(true);
    expect(entries.has("xl/worksheets/sheet1.xml")).toBe(true);

    const workbook = entries.get("xl/workbook.xml")!.content;
    expect(workbook).toContain('name="Hendelser"');

    const sheet1 = entries.get("xl/worksheets/sheet1.xml")!.content;
    expect(sheet1).toContain('t="inlineStr"');
    expect(sheet1).not.toContain("<f>");
    expect(sheet1).not.toContain("<f ");

    // Frozen header row + autoFilter
    expect(sheet1).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    expect(sheet1).toContain('<autoFilter ref="A1:C4"/>');

    // Control characters stripped
    expect(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(sheet1)).toBe(false);

    // Formula triggers must never appear unquoted at start of cell text
    expect(sheet1).not.toContain(">\uFF1DCMD|fullwidth<");
    expect(sheet1).not.toContain(">=CMD|");
    expect(sheet1).toContain(">&apos;=CMD|&apos;/C calc&apos;!A0<");
    expect(sheet1).toContain(">&apos;\uFF1DCMD|fullwidth<");
    expect(sheet1).toContain(">&apos;  +leading-space-trigger<");
    expect(sheet1).toContain("Normal rad æøå");
  });

  test("adds Utvalg cover sheet when selection metadata is supplied", () => {
    const bytes = buildXlsx(
      [
        {
          name: "Oppgaver",
          columns: [
            { key: "id", label: "ID" },
            { key: "status", label: "Status" },
          ],
          rows: [{ id: "W-1", status: "Åpen" }],
        },
      ],
      {
        selection: {
          title: "Arbeidsliste",
          exportedAt: "2026-12-16T09:00:00.000Z",
          filters: { Status: "Åpen", Område: "work" },
          notes: ["Eksportert fra Pulse"],
        },
      }
    );

    const entries = readZipEntries(bytes);
    expect(entries.has("xl/worksheets/sheet1.xml")).toBe(true);
    expect(entries.has("xl/worksheets/sheet2.xml")).toBe(true);

    const workbook = entries.get("xl/workbook.xml")!.content;
    expect(workbook).toContain('<sheet name="Utvalg" sheetId="1" r:id="rId1"/>');
    expect(workbook).toContain('<sheet name="Oppgaver" sheetId="2" r:id="rId2"/>');

    const utvalg = entries.get("xl/worksheets/sheet1.xml")!.content;
    expect(utvalg).toContain('t="inlineStr"');
    expect(utvalg).toContain("Arbeidsliste");
    expect(utvalg).toContain("2026-12-16T09:00:00.000Z");
    expect(utvalg).toContain("Eksportert fra Pulse");

    const dataSheet = entries.get("xl/worksheets/sheet2.xml")!.content;
    expect(dataSheet).toContain('<autoFilter ref="A1:B2"/>');
    expect(dataSheet).toContain("W-1");
  });
});
