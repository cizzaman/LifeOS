import { afterEach, expect, test } from "bun:test"
import { tailnetDenial } from "./tailnet-guard.ts"

const h = (o: Record<string, string> = {}) => new Headers(o)
afterEach(() => { delete process.env.LIFEOS_PULSE_ALLOWED_LOGINS; delete process.env.LIFEOS_PULSE_DENIED_IPS })

test("direct loopback request passes", () => {
  expect(tailnetDenial(h())).toBeNull()
})

test("proxied request: allowed login only, tagged node and empty allowlist refused", () => {
  const me = { "x-forwarded-for": "100.64.1.10", "tailscale-user-login": "Me@github" }
  expect(tailnetDenial(h(me))).not.toBeNull()
  process.env.LIFEOS_PULSE_ALLOWED_LOGINS = "other@x, me@github"
  expect(tailnetDenial(h(me))).toBeNull()
  expect(tailnetDenial(h({ "x-forwarded-for": "100.64.9.99" }))).not.toBeNull()
  expect(tailnetDenial(h({ "tailscale-user-login": "evil@x" }))).not.toBeNull()
  process.env.LIFEOS_PULSE_DENIED_IPS = "100.64.1.10"
  expect(tailnetDenial(h(me))).not.toBeNull()
})
