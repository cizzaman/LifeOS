import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import MarkdownRenderer from "./MarkdownRenderer";

const render = (md: string) => renderToStaticMarkup(<MarkdownRenderer content={md} />);

test("raw HTML is sanitized", () => {
  const html = render(
    [
      "<script>alert(1)</script>",
      "<img src=x onerror=\"alert(1)\">",
      "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
      "<svg onload=alert(1)></svg>",
      "<details open ontoggle=alert(1)><summary>s</summary>d</details>",
      "<a href=\"javascript:alert(1)\">a</a> [b](javascript:alert(1))",
      "[[note|<img src=x onerror=alert(1)>]]",
    ].join("\n\n"),
  );
  for (const bad of ["<script", "onerror", "onload", "ontoggle", "<iframe", "srcdoc", "javascript:", "<svg"]) {
    expect(html).not.toContain(bad);
  }
});

test("ordinary Markdown still renders", () => {
  const html = render(
    "## Tittel\n\n**fet** og [[Min note|lenke]]\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```\n\n<details><summary>Mer</summary>tekst</details>",
  );
  expect(html).toContain("<h2");
  expect(html).toContain("<strong");
  expect(html).toContain("href=\"/system?doc=min-note\"");
  expect(html).toContain("<table");
  expect(html).toContain("hljs");
  expect(html).toContain("<details>");
});
