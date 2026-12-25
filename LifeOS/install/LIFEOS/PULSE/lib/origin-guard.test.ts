/**
 * Who gets to write, tried over HTTP against a Pulse of its own: the real pipeline and modules, a free port and
 * made up data. The headers a browser adds on its own are spelled out, because they are what the guards read.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPulseFetchHandler } from "../pulse.ts"
import * as approvals from "../modules/approvals.ts"
import * as ask from "../modules/ask.ts"
import * as jobs from "../modules/jobs.ts"
import * as wishes from "../modules/wishes.ts"
import * as workshop from "../modules/workshop.ts"
import { MODULE_DEFAULTS } from "./modules.ts"
import { queryOpsEvents } from "./ops-events.ts"
import { foreignPageDenial } from "./origin-guard.ts"

const NAME = "pulse.example.test"
const OLD_VIEW = `https://${NAME}:31337`
const NEW_VIEW = `https://${NAME}:31338`
const LOOPBACK = "http://127.0.0.1:31337"
const ADDRESSES = [OLD_VIEW, NEW_VIEW, LOOPBACK]

type Sent = Record<string, string>
/** What Tailscale Serve adds to everything the owner's machines send, whatever made them send it. */
const SERVE: Sent = { "x-forwarded-for": "100.64.0.10", "tailscale-user-login": "owner@example.test" }
const sentTo = (address: string): Sent => ({
  host: new URL(address).host,
  ...(address.startsWith("https:") ? SERVE : {}),
})
/** From a page Pulse itself served at that address. */
const ownPage = (address: string): Sent => ({
  ...sentTo(address),
  origin: address,
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
})

const WISH = {
  kind: "feil", importance: "normal", place: "telos", link: "/telos",
  title: "Made up", description: "A made up wish.",
}

let dir: string
let server: ReturnType<typeof Bun.serve>
let ran: string[] = []
/** Every request that got past the guards and into a module. */
let reached: string[] = []

type Env = Record<string, string | undefined>
/** Everything the guards read from the environment, so the settings of the machine it runs on decide nothing. */
const ENV: Env = {
  LIFEOS_PULSE_EXTRA_HOSTS: NAME,
  LIFEOS_PULSE_ALLOWED_LOGINS: SERVE["tailscale-user-login"],
  LIFEOS_PULSE_DENIED_IPS: undefined,
  LIFEOS_READ_ONLY: undefined,
  LIFEOS_WISHES_MANAGERS: undefined,
}
const saved: Env = Object.fromEntries(Object.keys(ENV).map((name) => [name, process.env[name]]))
function setEnv(env: Env) {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

async function send(path: string, headers: Sent, body?: unknown, method = "POST") {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: res.status, code: json?.code as string | undefined, json }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "lifeos-origin-guard-"))
  writeFileSync(
    join(dir, "PULSE.toml"),
    `[[job]]\nname = "backup"\nschedule = "0 3 * * *"\ntype = "script"\ncommand = "true"\noutput = "log"\nenabled = true\n`,
  )
  setEnv(ENV)

  const module = (mod: any, opts: Record<string, unknown> = {}) => ({
    handleRequest: (req: Request, pathname: string) => {
      reached.push(`${req.method} ${pathname}`)
      return mod.handleRequest(req, pathname, { stateDir: dir, ...opts })
    },
  })
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createPulseFetchHandler({
      config: { port: 31337, modules: { ...MODULE_DEFAULTS }, jobs: [] },
      state: { version: 1, startedAt: Date.now(), jobs: {} },
      stateDir: dir,
      loadedModules: [],
      recordTrafficEventFn: () => true,
      modules: {
        jobsModule: module(jobs, {
          daemonDir: dir,
          userTomlPath: join(dir, "PULSE.user.toml"),
          runJob: async (job: { name: string }) => { ran.push(job.name); return { status: "ok" } },
        }),
        wishesModule: module(wishes),
        approvalsModule: module(approvals),
        askModule: module(ask, { lifeosDir: dir, proposalsPath: join(dir, "proposals.jsonl") }),
        workshopModule: module(workshop),
      },
    }),
  })
})

afterAll(() => {
  server.stop(true)
  setEnv(saved)
  rmSync(dir, { recursive: true, force: true })
})

test("a page from somewhere else starts no job, makes no wish and reaches no API route", async () => {
  const elsewhere: Record<string, Sent> = {
    "another site": { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" },
    "another app on the same machine": { origin: `https://${NAME}:8443`, "sec-fetch-site": "same-site" },
    "a sandboxed frame": { origin: "null", "sec-fetch-site": "cross-site" },
    "an image or a script tag": { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
    "an older browser on another site": { origin: "https://elsewhere.example" },
    "an older browser on another app on the same machine": { origin: `https://${NAME}` },
    "an older browser in a sandboxed frame": { origin: "null" },
  }
  for (const address of ADDRESSES) {
    for (const [who, from] of Object.entries(elsewhere)) {
      const headers = { ...sentTo(address), ...from }
      const at = `${who} -> ${address}`
      ran = []
      reached = []
      expect((await send("/api/jobs/backup/run", headers)).status, at).toBe(403)
      expect((await send("/api/wishes", headers, WISH)).status, at).toBe(403)
      expect((await send("/api/wishes/1", headers, undefined, "DELETE")).status, at).toBe(403)
      expect((await send("/api/not/a/route", headers)).status, at).toBe(403)
      expect((await send("/api/jobs", headers, undefined, "GET")).status, at).toBe(403)
      expect(ran, at).toEqual([])
      expect(reached, at).toEqual([])
    }
  }
  expect((await send("/api/wishes", ownPage(LOOPBACK), undefined, "GET")).json.total).toBe(0)
  // The owner can see which page tried.
  const denied = queryOpsEvents({ stateDir: dir, eventType: "security.denied", limit: 500 }).map((e) => e.detail)
  expect(denied).toContainEqual({ reason: "foreign_page", page: "https://elsewhere.example" })
})

test("Pulse's own pages write the same at every address, and other pages can still link to them", async () => {
  for (const address of ADDRESSES) {
    ran = []
    expect((await send("/api/jobs/backup/run", ownPage(address))).status, address).toBe(200)
    expect(ran, address).toEqual(["backup"])
    expect((await send("/api/wishes", ownPage(address), WISH)).status, address).toBe(201)

    // A browser that is too old for Sec-Fetch-Site, or a plain http name it does not send it to.
    const { "sec-fetch-site": _site, "sec-fetch-mode": _mode, ...older } = ownPage(address)
    expect((await send("/api/jobs/backup/run", older)).status, address).toBe(200)

    // Typed into the address bar, and a link from another site: to a page, or to one of the owner's own under /pages.
    expect((await send("/api/jobs", { ...sentTo(address), "sec-fetch-site": "none" }, undefined, "GET")).status).toBe(200)
    const link = { ...sentTo(address), "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }
    expect((await send("/jobs", link, undefined, "GET")).status, address).not.toBe(403)
    expect((await send("/api/pages/made-up", link, undefined, "GET")).status, address).not.toBe(403)
    for (const more of ["/api/pages", "/api/pages/made-up/more", "/api/pages/..%2Fjobs"]) {
      expect((await send(more, link, undefined, "GET")).status, `${more} at ${address}`).toBe(403)
    }
    expect((await send("/api/pages/made-up", link)).status, address).toBe(403)
  }
  // The workshop loads its blocks from a sandboxed frame.
  const frame = { ...sentTo(NEW_VIEW), origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }
  expect((await send("/api/workshop/kit.js", frame, undefined, "GET")).status).toBe(200)

  // LIFEOS_PULSE_BIND_ALL opens addresses host-guard does not know, on plain http.
  const lan = (origin: string) =>
    new Request("http://192.0.2.7:31337/api/wishes", { method: "POST", headers: { host: "192.0.2.7:31337", origin } })
  expect(foreignPageDenial(lan("http://192.0.2.7:31337"), "/api/wishes", 31337)).toBeNull()
  expect(foreignPageDenial(lan("http://192.0.2.7:8000"), "/api/wishes", 31337)).not.toBeNull()
})

test("hooks, jobs and tools without a browser write as before", async () => {
  const tools: Record<string, Sent> = {
    "curl and Bun": sentTo(LOOPBACK),
    "Node's fetch": { ...sentTo(LOOPBACK), "sec-fetch-mode": "cors" },
    "a tool on another of the owner's machines": sentTo(OLD_VIEW),
  }
  for (const [who, headers] of Object.entries(tools)) {
    ran = []
    expect((await send("/api/jobs/backup/run", headers)).status, who).toBe(200)
    expect(ran, who).toEqual(["backup"])
    expect((await send("/api/wishes", headers, WISH)).status, who).toBe(201)
  }
})

test("an agent on the machine cannot say yes to its own action by leaving something out", async () => {
  const request = async (channel: string): Promise<string> => {
    const action = { actionId: "send_external_notification", payload: { channel, title: "Made up" } }
    return (await send("/api/approvals", sentTo(LOOPBACK), action)).json.approval.id
  }
  const status = async (id: string) =>
    (await send(`/api/approvals/${id}`, sentTo(LOOPBACK), undefined, "GET")).json.approval.status
  const id = await request("ntfy")
  const wish: number = (await send("/api/wishes", sentTo(LOOPBACK), WISH)).json.wish.id

  const agents: Record<string, Sent> = {
    "curl on loopback": sentTo(LOOPBACK),
    "curl through Tailscale Serve": sentTo(OLD_VIEW),
    "a user agent that looks like a browser": { ...sentTo(LOOPBACK), "user-agent": "Mozilla/5.0" },
    "Node's fetch": { ...sentTo(LOOPBACK), "sec-fetch-mode": "cors" },
    "only the origin": { ...sentTo(LOOPBACK), origin: LOOPBACK },
    "only the site": { ...sentTo(LOOPBACK), "sec-fetch-site": "same-origin" },
    "an origin that is not the address": { ...sentTo(LOOPBACK), "sec-fetch-site": "same-origin", origin: OLD_VIEW },
    "a browser that also carries a token": { ...ownPage(LOOPBACK), authorization: "Bearer made-up" },
  }
  for (const [who, headers] of Object.entries(agents)) {
    for (const [path, body] of [
      [`/api/approvals/${id}/approve`, {}],
      [`/api/approvals/${id}/reject`, {}],
      [`/api/approvals/${id}/secret`, undefined],
      ["/api/ask/confirm", { approvalId: id, decision: "approve" }],
      ["/api/ask/rules", { question: "ja", pendingApprovalId: id }],
      [`/api/wishes/${wish}/approve`, {}],
      ["/api/system/readonly", { enabled: true }],
    ] as const) {
      const res = await send(path, headers, body)
      expect([res.status, res.code], `${who}: ${path}`).toEqual([403, "interactive_session_required"])
    }
    expect(await status(id), who).toBe("pending")
  }
  const denied = queryOpsEvents({ stateDir: dir, eventType: "security.denied", limit: 500 }).map((e) => e.detail)
  expect(denied).toContainEqual({ reason: "not_a_browser", approvalId: id })

  // The owner, in the browser, at each address.
  for (const [i, address] of ADDRESSES.entries()) {
    const mine = i === 0 ? id : await request(["discord", "email"][i - 1]!)
    expect((await send(`/api/approvals/${mine}/approve`, ownPage(address), {})).json.approval.status, address).toBe("approved")
    expect((await send(`/api/wishes/${wish}/approve`, ownPage(address), {})).status, address).toBe(200)
  }

  // It can still turn off the yes that wishes need, as the owner does with the CLI. That leaves a trace.
  expect((await send("/api/wishes/access", sentTo(LOOPBACK), { mode: "direct" }, "PATCH")).status).toBe(200)
  expect(queryOpsEvents({ stateDir: dir, eventType: "wish.settings_changed" })).toMatchObject([
    { severity: "warn", detail: { mode: "direct", modeBefore: "approval", browser: false } },
  ])
})
