import { describe, expect, test } from "bun:test";
import {
  createMarkerStreamBuffer,
  holdBack,
  parseAnswerPieces,
  parseSseBuffer,
} from "./stream-kit";

describe("ask/stream-kit — holdBack (F-081)", () => {
  test("holds incomplete [[L1]] and [1] markers across SSE chunk boundaries", () => {
    expect(holdBack("Se [[")).toEqual({ emit: "Se ", held: "[[" });
    expect(holdBack("Se [[L1")).toEqual({ emit: "Se ", held: "[[L1" });
    expect(holdBack("Se [[L1]")).toEqual({ emit: "Se ", held: "[[L1]" });
    expect(holdBack("Se [[L1]] ferdig")).toEqual({ emit: "Se [[L1]] ferdig", held: "" });

    expect(holdBack("Tall [")).toEqual({ emit: "Tall ", held: "[" });
    expect(holdBack("Tall [12")).toEqual({ emit: "Tall ", held: "[12" });
    expect(holdBack("Tall [1, ")).toEqual({ emit: "Tall ", held: "[1, " });
    expect(holdBack("Tall [12] ok")).toEqual({ emit: "Tall [12] ok", held: "" });
  });

  test("reconstructs split markers cleanly through createMarkerStreamBuffer", () => {
    const buf = createMarkerStreamBuffer();
    const out1 = buf.push("Åpne [[");
    const out2 = buf.push("L1]");
    const out3 = buf.push("] og se kilde [");
    const out4 = buf.push("2] nå.");
    const tail = buf.flush();

    expect(out1).toBe("Åpne ");
    expect(out2).toBe("");
    expect(out3).toBe("[[L1]] og se kilde ");
    expect(out4).toBe("[2] nå.");
    expect(tail).toBe("");
    expect(out1 + out2 + out3 + out4 + tail).toBe("Åpne [[L1]] og se kilde [2] nå.");
  });
});

describe("ask/stream-kit — parseAnswerPieces (F-081)", () => {
  test("converts verified [[L1]] to safe local links and [n] to ref buttons", () => {
    const pieces = parseAnswerPieces(
      "Se dokumentasjonen [[L1]] og kilde [1, 2].",
      {
        L1: { id: "L1", title: "Docs Portal", href: "/docs?doc=portal" },
      },
      [
        { refId: 1, title: "TELOS.md", href: "/telos", excerpt: "Mål" },
        { refId: 2, title: "PROJECTS.md", href: "/work", excerpt: "Prosjekter" },
      ],
    );

    expect(pieces).toEqual([
      { type: "text", text: "Se dokumentasjonen " },
      { type: "link", id: "L1", title: "Docs Portal", href: "/docs?doc=portal" },
      { type: "text", text: " og kilde " },
      { type: "ref", refId: 1, label: "1: TELOS.md", available: true },
      { type: "text", text: " " },
      { type: "ref", refId: 2, label: "2: PROJECTS.md", available: true },
      { type: "text", text: "." },
    ]);
  });

  test("rejects external or javascript: links and never makes unknown [[Lx]] clickable", () => {
    const pieces = parseAnswerPieces(
      "Utrygg [[L1]] og ukjent [[L9]] samt markdown [1](https://example.com).",
      {
        L1: { id: "L1", title: "Ond lenke", href: "javascript:alert(1)" },
      },
    );

    expect(pieces.some((p) => p.type === "link")).toBe(false);
    expect(pieces.some((p) => p.type === "ref")).toBe(false);
    expect(pieces.map((p) => (p.type === "text" ? p.text : "")).join("")).toBe(
      "Utrygg Ond lenke og ukjent [[L9]] samt markdown [1](https://example.com).",
    );
  });
});

describe("ask/stream-kit — parseSseBuffer", () => {
  test("parses complete frames and keeps trailing partial frame", () => {
    const raw =
      ": ping\n\n" +
      'event: run\ndata: {"runId":"r1"}\n\n' +
      'event: text\ndata: {"delta":"Hei"}\n\n' +
      'event: text\ndata: {"delta":"ver';

    const { events, rest } = parseSseBuffer(raw);
    expect(events).toEqual([
      { event: "run", data: { runId: "r1" } },
      { event: "text", data: { delta: "Hei" } },
    ]);
    expect(rest).toBe('event: text\ndata: {"delta":"ver');
  });
});
