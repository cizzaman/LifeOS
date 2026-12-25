import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { handleUserPagesRequest, MAX_PAGE_BYTES } from "./user-pages.ts"

const dir = mkdtempSync(join(tmpdir(), "user-pages-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

mkdirSync(join(dir, "docs"))
writeFileSync(join(dir, "docs", "listed.html"), "<p>listed</p>")
writeFileSync(join(dir, "docs", "unlisted.html"), "<p>unlisted</p>")
writeFileSync(join(dir, "secret.txt"), "secret")
writeFileSync(join(dir, "docs", "big.html"), "x".repeat(MAX_PAGE_BYTES + 1))
symlinkSync(join(dir, "secret.txt"), join(dir, "docs", "sneaky.html"))

const config = join(dir, "pages.yaml")
writeFileSync(
  config,
  [
    "pages:",
    `  - { slug: listed, title: Listed, path: ${join(dir, "docs", "listed.html")} }`,
    `  - { slug: text, title: Text, path: ${join(dir, "secret.txt")} }`,
    `  - { slug: relative, title: Rel, path: docs/listed.html }`,
    `  - { slug: big, title: Big, path: ${join(dir, "docs", "big.html")} }`,
    `  - { slug: sneaky, title: Sneaky, path: ${join(dir, "docs", "sneaky.html")} }`,
    `  - { slug: ../x, title: Bad, path: ${join(dir, "docs", "unlisted.html")} }`,
  ].join("\n"),
)

const get = (p: string) => handleUserPagesRequest(p, config)

test("a listed page is served sandboxed", async () => {
  const res = get("/api/pages/listed")!
  expect(res.status).toBe(200)
  expect(await res.text()).toBe("<p>listed</p>")
  expect(res.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
})

test("the index lists slugs and titles but no paths", async () => {
  const body = await get("/api/pages")!.json()
  expect(body.pages.map((p: { slug: string }) => p.slug)).toEqual(["listed", "big", "sneaky"])
  expect(JSON.stringify(body)).not.toContain(dir)
})

test("unlisted, traversal, non-HTML, oversized and symlinked-away files are refused", () => {
  for (const p of [
    "/api/pages/unlisted",
    "/api/pages/../secret.txt",
    "/api/pages/..%2Fsecret.txt",
    "/api/pages/listed/../text",
    "/api/pages/text",
    "/api/pages/relative",
    "/api/pages/big",
    "/api/pages/sneaky",
    "/api/pages/" + encodeURIComponent(join(dir, "docs", "unlisted.html")),
  ]) {
    expect(get(p)!.status).toBe(404)
  }
})

test("other paths fall through and a missing config lists nothing", async () => {
  expect(get("/api/pagesx")).toBeNull()
  const body = await handleUserPagesRequest("/api/pages", join(dir, "missing.yaml"))!.json()
  expect(body.pages).toEqual([])
})
