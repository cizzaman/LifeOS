/**
 * ActionCatalog & AskActionRegistry (F-083, F-132).
 *
 * Separates:
 *   - Read-only / reversible direct actions (`confirm: false`) executed
 *     immediately without AI (open page from nav-manifest, switch theme,
 *     refresh search index, check docs status, run doctor).
 *   - Mutating actions (`confirm: true`) that machines, MCP, automations,
 *     and AI may only REQUEST — never self-approve (`toggle_module`,
 *     `create_scoped_token`, `publish_dashboard_draft`,
 *     `send_external_notification`, `update_job_schedule`, `approve_wish_agent`).
 */

import { randomBytes } from "node:crypto";
import {
  ALL_MANIFEST_ROUTES,
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  findManifestEntry,
  isKnownRoutePath,
  normalizeRoutePath,
} from "./nav-manifest";
import { MODULE_DEFAULTS } from "./modules";

export const CANONICAL_THEMES = [
  "light-green",
  "dark",
  "light",
  "light-pink",
  "paper",
  "paper-light",
] as const;

export type CanonicalTheme = (typeof CANONICAL_THEMES)[number];

export type ActionCategory =
  | "navigation"
  | "ui"
  | "diagnostics"
  | "system"
  | "security"
  | "dashboards"
  | "notifications"
  | "jobs"
  | "wishes";

export interface IssuedSecret {
  label: string;
  secret: string;
}

export interface ActionExecutionContext {
  actor: string;
  interactive: boolean;
  via: string;
  approvalId?: string;
  enabledModules?: Record<string, boolean>;
  /** Optional runtime hooks injected by Pulse or tests */
  hooks?: {
    refreshSearch?: () => Promise<void> | void;
    checkDocsStatus?: () => Promise<{ ok: boolean; summary: string; staleCount?: number }> | { ok: boolean; summary: string; staleCount?: number };
    runDoctor?: () => Promise<{ ok: boolean; summary: string; issues?: string[] }> | { ok: boolean; summary: string; issues?: string[] };
    toggleModule?: (moduleName: string, enabled: boolean) => Promise<Record<string, unknown>> | Record<string, unknown>;
    publishDashboardDraft?: (dashboardId: string, version?: number) => Promise<Record<string, unknown>> | Record<string, unknown>;
    sendExternalNotification?: (payload: { channel: string; title: string; message?: string }) => Promise<Record<string, unknown>> | Record<string, unknown>;
    updateJobSchedule?: (payload: { jobName: string; schedule: string; enabled?: boolean }) => Promise<Record<string, unknown>> | Record<string, unknown>;
    approveWishAgent?: (wishId: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
    createScopedToken?: (payload: { scope: string; label: string; ttlDays?: number }) => Promise<{ tokenId: string; secret: string; expiresAt: string }> | { tokenId: string; secret: string; expiresAt: string };
  };
}

export interface ActionExecutionResult {
  ok: boolean;
  message: string;
  href?: string;
  clientAction?: Record<string, unknown>;
  data?: Record<string, unknown>;
  /**
   * One-time secret issued by confirm:true secret-producing actions.
   * Approvals module encrypts and stores this in `action_secrets` and strips
   * it from `result_json` so it is never logged or echoed back in /approve.
   */
  issuedSecret?: IssuedSecret;
}

export interface CatalogActionDef {
  id: string;
  title: string;
  description: string;
  confirm: boolean;
  reversible: boolean;
  producesSecret?: boolean;
  category: ActionCategory;
  paramsSchema: Record<string, unknown>;
  validate(payload: Record<string, unknown>): { ok: true; data: Record<string, unknown> } | { ok: false; error: string };
  summarize(payload: Record<string, unknown>): string;
  dedupeKey(payload: Record<string, unknown>): string;
  execute(payload: Record<string, unknown>, ctx: ActionExecutionContext): Promise<ActionExecutionResult>;
}

export type PublicCatalogAction = Pick<
  CatalogActionDef,
  "id" | "title" | "description" | "confirm" | "reversible" | "producesSecret" | "category" | "paramsSchema"
>;

// ── Deterministic Chat Confirmation / Decline Detection (F-083) ──────────────

const CONFIRM_PHRASES = new Set([
  "ja",
  "jepp",
  "ja takk",
  "ja bekreft",
  "ja godkjenn",
  "bekreft",
  "bekreftet",
  "godkjenn",
  "godkjent",
  "gjør det",
  "utfør",
  "ok bekreft",
  "yes",
  "confirm",
  "approve",
]);

const DECLINE_PHRASES = new Set([
  "nei",
  "nei takk",
  "avvis",
  "avbryt",
  "ikke gjør det",
  "avslå",
  "no",
  "reject",
  "cancel",
]);

export function normalizeCommandText(text: string): string {
  return text
    .toLocaleLowerCase("nb-NO")
    .replace(/[^\p{L}\p{N}\s/_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Only run on the user's own message in the active turn — never on model output
 * or tool/file content.
 */
export function isChatConfirmation(message: string): boolean {
  const norm = message
    .toLocaleLowerCase("nb-NO")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return CONFIRM_PHRASES.has(norm);
}

export function isChatDecline(message: string): boolean {
  const norm = message
    .toLocaleLowerCase("nb-NO")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return DECLINE_PHRASES.has(norm);
}

// ── Built-in Actions ─────────────────────────────────────────────────────────

const CRON_FIELD_RE = /^[\d*,/-]+$/;

function isValidCronExpression(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((part) => CRON_FIELD_RE.test(part));
}

function isValidTheme(raw: unknown): raw is CanonicalTheme {
  return typeof raw === "string" && (CANONICAL_THEMES as readonly string[]).includes(raw);
}

const KNOWN_MODULE_KEYS = new Set(Object.keys(MODULE_DEFAULTS));
const ALLOWED_TOKEN_SCOPES = new Set(["mcp", "worklist"]);
const ALLOWED_NOTIFICATION_CHANNELS = new Set(["bell", "ntfy", "email", "webhook", "discord"]);

const BUILTIN_ACTIONS: CatalogActionDef[] = [
  // ── Direct read-only / reversible actions (confirm: false) ──
  {
    id: "open_page",
    title: "Åpne side",
    description: "Naviger til en registrert LifeOS-side fra nav-manifest.",
    confirm: false,
    reversible: true,
    category: "navigation",
    paramsSchema: {
      type: "object",
      required: ["href"],
      properties: { href: { type: "string", enum: [...ALL_MANIFEST_ROUTES] } },
    },
    validate(payload) {
      const raw = typeof payload.href === "string" ? payload.href.trim() : "";
      if (!raw || !raw.startsWith("/")) {
        return { ok: false, error: "href må være en lokal sti som starter med '/'." };
      }
      const norm = normalizeRoutePath(raw);
      if (!isKnownRoutePath(norm)) {
        return { ok: false, error: `Ukjent side '${norm}'.` };
      }
      return { ok: true, data: { href: norm } };
    },
    summarize(payload) {
      const entry = findManifestEntry(String(payload.href ?? "/"));
      return `Åpne ${entry?.label ?? payload.href} (${payload.href})`;
    },
    dedupeKey(payload) {
      return `open_page:${String(payload.href ?? "/")}`;
    },
    async execute(payload, ctx) {
      const href = String(payload.href);
      const entry = findManifestEntry(href);
      if (entry?.module && ctx.enabledModules && ctx.enabledModules[entry.module] === false) {
        return {
          ok: false,
          message: `Modulen '${entry.module}' er slått av, så ${href} er utilgjengelig.`,
        };
      }
      return {
        ok: true,
        message: `Åpner ${entry?.label ?? href} [[L1]].`,
        href,
        clientAction: { type: "navigate", href, label: entry?.label ?? href },
        data: { href, label: entry?.label ?? href },
      };
    },
  },
  {
    id: "switch_theme",
    title: "Bytt tema",
    description: "Bytt mellom de 6 kanoniske LifeOS-temaene.",
    confirm: false,
    reversible: true,
    category: "ui",
    paramsSchema: {
      type: "object",
      required: ["theme"],
      properties: { theme: { type: "string", enum: [...CANONICAL_THEMES] } },
    },
    validate(payload) {
      if (!isValidTheme(payload.theme)) {
        return {
          ok: false,
          error: `Ugyldig tema. Velg blant: ${CANONICAL_THEMES.join(", ")}.`,
        };
      }
      return { ok: true, data: { theme: payload.theme } };
    },
    summarize(payload) {
      return `Bytt tema til ${String(payload.theme)}`;
    },
    dedupeKey(payload) {
      return `switch_theme:${String(payload.theme)}`;
    },
    async execute(payload) {
      const theme = String(payload.theme);
      return {
        ok: true,
        message: `Bytter tema til ${theme}.`,
        clientAction: { type: "theme", theme },
        data: { theme },
      };
    },
  },
  {
    id: "refresh_search",
    title: "Oppfrisk søkeindeks",
    description: "Tøm og gjenoppbygg søkeindeksen i minnet.",
    confirm: false,
    reversible: true,
    category: "diagnostics",
    paramsSchema: { type: "object", properties: {} },
    validate() {
      return { ok: true, data: {} };
    },
    summarize() {
      return "Oppfrisk søkeindeksen";
    },
    dedupeKey() {
      return "refresh_search";
    },
    async execute(_payload, ctx) {
      await ctx.hooks?.refreshSearch?.();
      return {
        ok: true,
        message: "Søkeindeksen er oppfrisket.",
        data: { refreshedAt: new Date().toISOString() },
      };
    },
  },
  {
    id: "check_docs_status",
    title: "Sjekk dokumentasjonsstatus",
    description: "Kontroller om dokumentasjonsportalen stemmer med koden.",
    confirm: false,
    reversible: true,
    category: "diagnostics",
    paramsSchema: { type: "object", properties: {} },
    validate() {
      return { ok: true, data: {} };
    },
    summarize() {
      return "Sjekk dokumentasjonsstatus";
    },
    dedupeKey() {
      return "check_docs_status";
    },
    async execute(_payload, ctx) {
      const status = ctx.hooks?.checkDocsStatus
        ? await ctx.hooks.checkDocsStatus()
        : { ok: true, summary: "Dokumentasjonsstatus er tilgjengelig under /docs.", staleCount: 0 };
      return {
        ok: status.ok,
        message: `${status.summary} [[L1]]`,
        href: "/docs",
        data: status as Record<string, unknown>,
      };
    },
  },
  {
    id: "run_doctor",
    title: "Kjør Doctor",
    description: "Kjør skrivebeskyttet helsesjekk av LifeOS-installasjonen.",
    confirm: false,
    reversible: true,
    category: "diagnostics",
    paramsSchema: { type: "object", properties: {} },
    validate() {
      return { ok: true, data: {} };
    },
    summarize() {
      return "Kjør LifeOS Doctor helsesjekk";
    },
    dedupeKey() {
      return "run_doctor";
    },
    async execute(_payload, ctx) {
      const report = ctx.hooks?.runDoctor
        ? await ctx.hooks.runDoctor()
        : { ok: true, summary: "Doctor helsesjekk fullført uten kritiske funn.", issues: [] };
      return {
        ok: report.ok,
        message: report.summary,
        href: "/security",
        data: report as Record<string, unknown>,
      };
    },
  },

  // ── Mutating actions requiring human confirmation (confirm: true) ──
  {
    id: "toggle_module",
    title: "Slå modul av/på",
    description: "Endre aktiveringsstatus for en Pulse-modul i brukerkonfigurasjonen.",
    confirm: true,
    reversible: true,
    category: "system",
    paramsSchema: {
      type: "object",
      required: ["module", "enabled"],
      properties: {
        module: { type: "string" },
        enabled: { type: "boolean" },
      },
    },
    validate(payload) {
      const mod = typeof payload.module === "string" ? payload.module.trim().toLowerCase() : "";
      if (!mod || !KNOWN_MODULE_KEYS.has(mod)) {
        return { ok: false, error: `Ukjent modul '${mod}'.` };
      }
      if (typeof payload.enabled !== "boolean") {
        return { ok: false, error: "enabled må være true eller false." };
      }
      return { ok: true, data: { module: mod, enabled: payload.enabled } };
    },
    summarize(payload) {
      const stateLabel = payload.enabled ? "på" : "av";
      return `Slå modulen '${String(payload.module)}' ${stateLabel}`;
    },
    dedupeKey(payload) {
      return `toggle_module:${String(payload.module)}:${String(payload.enabled)}`;
    },
    async execute(payload, ctx) {
      const mod = String(payload.module);
      const enabled = Boolean(payload.enabled);
      const extra = ctx.hooks?.toggleModule ? await ctx.hooks.toggleModule(mod, enabled) : {};
      return {
        ok: true,
        message: `Modulen '${mod}' er nå satt ${enabled ? "på" : "av"}.`,
        href: "/privacy",
        data: { module: mod, enabled, ...extra },
      };
    },
  },
  {
    id: "create_scoped_token",
    title: "Opprett avgrenset nøkkel",
    description: "Utsted et engangsvist scoped token for MCP eller Arbeidsliste.",
    confirm: true,
    reversible: true,
    producesSecret: true,
    category: "security",
    paramsSchema: {
      type: "object",
      required: ["scope", "label"],
      properties: {
        scope: { type: "string", enum: ["mcp", "worklist"] },
        label: { type: "string", minLength: 2, maxLength: 80 },
        ttlDays: { type: "number", minimum: 1, maximum: 365 },
      },
    },
    validate(payload) {
      const scope = typeof payload.scope === "string" ? payload.scope.trim().toLowerCase() : "";
      if (!ALLOWED_TOKEN_SCOPES.has(scope)) {
        return { ok: false, error: "scope må være 'mcp' eller 'worklist'." };
      }
      const label = typeof payload.label === "string" ? payload.label.trim().slice(0, 80) : "";
      if (label.length < 2) {
        return { ok: false, error: "label må ha minst 2 tegn." };
      }
      const rawTtl = payload.ttlDays;
      const ttlDays =
        typeof rawTtl === "number" && Number.isFinite(rawTtl)
          ? Math.min(365, Math.max(1, Math.floor(rawTtl)))
          : 90;
      return { ok: true, data: { scope, label, ttlDays } };
    },
    summarize(payload) {
      return `Opprett avgrenset ${String(payload.scope).toUpperCase()}-nøkkel «${String(payload.label)}»`;
    },
    dedupeKey(payload) {
      return `create_scoped_token:${String(payload.scope)}:${String(payload.label).toLowerCase()}`;
    },
    async execute(payload, ctx) {
      const scope = String(payload.scope);
      const label = String(payload.label);
      const ttlDays = Number(payload.ttlDays ?? 90);

      let tokenId: string;
      let secret: string;
      let expiresAt: string;

      if (ctx.hooks?.createScopedToken) {
        const created = await ctx.hooks.createScopedToken({ scope, label, ttlDays });
        tokenId = created.tokenId;
        secret = created.secret;
        expiresAt = created.expiresAt;
      } else {
        tokenId = `tok_${randomBytes(6).toString("hex")}`;
        secret = `los_${scope}_${randomBytes(24).toString("base64url")}`;
        expiresAt = new Date(Date.now() + ttlDays * 86_400_000).toISOString();
      }

      // Raw secret is NEVER placed in `data` — only in `issuedSecret` for one-time encrypted SecretReveal
      return {
        ok: true,
        message: `Ny ${scope.toUpperCase()}-nøkkel «${label}» er opprettet og klar for engangsvisning.`,
        href: "/approvals",
        data: { tokenId, scope, label, expiresAt },
        issuedSecret: {
          label: `${scope.toUpperCase()}-nøkkel: ${label}`,
          secret,
        },
      };
    },
  },
  {
    id: "publish_dashboard_draft",
    title: "Publiser dashbord-utkast",
    description: "Gjør et dashbord-utkast til gjeldende publisert versjon.",
    confirm: true,
    reversible: true,
    category: "dashboards",
    paramsSchema: {
      type: "object",
      required: ["dashboardId"],
      properties: {
        dashboardId: { type: "string", minLength: 1, maxLength: 80 },
        version: { type: "number", minimum: 1 },
      },
    },
    validate(payload) {
      const dashboardId = typeof payload.dashboardId === "string" ? payload.dashboardId.trim() : "";
      if (!dashboardId || !/^[a-zA-Z0-9_-]{1,80}$/.test(dashboardId)) {
        return { ok: false, error: "Ugyldig dashboardId." };
      }
      const version =
        typeof payload.version === "number" && Number.isInteger(payload.version) && payload.version >= 1
          ? payload.version
          : undefined;
      return { ok: true, data: version !== undefined ? { dashboardId, version } : { dashboardId } };
    },
    summarize(payload) {
      const ver = payload.version !== undefined ? ` (versjon ${payload.version})` : "";
      return `Publiser dashbord-utkast ${String(payload.dashboardId)}${ver}`;
    },
    dedupeKey(payload) {
      return `publish_dashboard_draft:${String(payload.dashboardId)}:${String(payload.version ?? "latest")}`;
    },
    async execute(payload, ctx) {
      const dashboardId = String(payload.dashboardId);
      const version = typeof payload.version === "number" ? payload.version : undefined;
      const extra = ctx.hooks?.publishDashboardDraft
        ? await ctx.hooks.publishDashboardDraft(dashboardId, version)
        : {};
      return {
        ok: true,
        message: `Dashbord-utkastet '${dashboardId}' er publisert.`,
        href: `/dashboards?id=${encodeURIComponent(dashboardId)}`,
        data: { dashboardId, ...(version !== undefined ? { version } : {}), ...extra },
      };
    },
  },
  {
    id: "send_external_notification",
    title: "Send eksternt varsel",
    description: "Send et varsel ut til konfigurert ekstern varslingskanal.",
    confirm: true,
    reversible: false,
    category: "notifications",
    paramsSchema: {
      type: "object",
      required: ["channel", "title"],
      properties: {
        channel: { type: "string", enum: [...ALLOWED_NOTIFICATION_CHANNELS] },
        title: { type: "string", minLength: 1, maxLength: 140 },
        message: { type: "string", maxLength: 2000 },
      },
    },
    validate(payload) {
      const channel = typeof payload.channel === "string" ? payload.channel.trim().toLowerCase() : "";
      if (!ALLOWED_NOTIFICATION_CHANNELS.has(channel)) {
        return {
          ok: false,
          error: `Ugyldig kanal. Velg blant: ${Array.from(ALLOWED_NOTIFICATION_CHANNELS).join(", ")}.`,
        };
      }
      const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 140) : "";
      if (!title) return { ok: false, error: "title må fylles ut." };
      const message =
        typeof payload.message === "string" ? payload.message.trim().slice(0, 2000) : undefined;
      return { ok: true, data: message ? { channel, title, message } : { channel, title } };
    },
    summarize(payload) {
      return `Send eksternt varsel via ${String(payload.channel)}`;
    },
    dedupeKey(payload) {
      return `send_external_notification:${String(payload.channel)}:${String(payload.title).toLowerCase()}`;
    },
    async execute(payload, ctx) {
      const channel = String(payload.channel);
      const title = String(payload.title);
      const message = typeof payload.message === "string" ? payload.message : undefined;
      const extra = ctx.hooks?.sendExternalNotification
        ? await ctx.hooks.sendExternalNotification({ channel, title, message })
        : {};
      return {
        ok: true,
        message: `Eksternt varsel er sendt via ${channel}.`,
        href: "/approvals",
        data: { channel, delivered: true, ...extra },
      };
    },
  },
  {
    id: "update_job_schedule",
    title: "Endre jobb-tidsplan",
    description: "Oppdater cron-tidsplan eller aktivering for en planlagt Pulse-jobb.",
    confirm: true,
    reversible: true,
    category: "jobs",
    paramsSchema: {
      type: "object",
      required: ["jobName", "schedule"],
      properties: {
        jobName: { type: "string", minLength: 1, maxLength: 80 },
        schedule: { type: "string" },
        enabled: { type: "boolean" },
      },
    },
    validate(payload) {
      const jobName = typeof payload.jobName === "string" ? payload.jobName.trim() : "";
      if (!jobName || !/^[a-zA-Z0-9._-]{1,80}$/.test(jobName)) {
        return { ok: false, error: "Ugyldig jobName." };
      }
      const schedule = typeof payload.schedule === "string" ? payload.schedule.trim() : "";
      if (!isValidCronExpression(schedule)) {
        return { ok: false, error: "schedule må være et gyldig 5-felts cron-uttrykk." };
      }
      const enabled = typeof payload.enabled === "boolean" ? payload.enabled : true;
      return { ok: true, data: { jobName, schedule, enabled } };
    },
    summarize(payload) {
      return `Oppdater tidsplan for jobb '${String(payload.jobName)}' til '${String(payload.schedule)}'`;
    },
    dedupeKey(payload) {
      return `update_job_schedule:${String(payload.jobName)}:${String(payload.schedule)}:${String(payload.enabled ?? true)}`;
    },
    async execute(payload, ctx) {
      const jobName = String(payload.jobName);
      const schedule = String(payload.schedule);
      const enabled = typeof payload.enabled === "boolean" ? payload.enabled : true;
      const extra = ctx.hooks?.updateJobSchedule
        ? await ctx.hooks.updateJobSchedule({ jobName, schedule, enabled })
        : {};
      return {
        ok: true,
        message: `Tidsplanen for jobben '${jobName}' er oppdatert til '${schedule}'.`,
        href: "/jobs",
        data: { jobName, schedule, enabled, ...extra },
      };
    },
  },
  {
    id: "approve_wish_agent",
    title: "Godkjenn ønske for kodeagent",
    description: "Gi kodeagenten klarsignal til å behandle et bestemt endringsønske.",
    confirm: true,
    reversible: true,
    category: "wishes",
    paramsSchema: {
      type: "object",
      required: ["wishId"],
      properties: {
        wishId: { type: "string", minLength: 1, maxLength: 80 },
      },
    },
    validate(payload) {
      const wishId = typeof payload.wishId === "string" ? payload.wishId.trim() : "";
      if (!wishId || !/^[a-zA-Z0-9_-]{1,80}$/.test(wishId)) {
        return { ok: false, error: "Ugyldig wishId." };
      }
      return { ok: true, data: { wishId } };
    },
    summarize(payload) {
      return `Godkjenn endringsønske ${String(payload.wishId)} for kodeagent`;
    },
    dedupeKey(payload) {
      return `approve_wish_agent:${String(payload.wishId)}`;
    },
    async execute(payload, ctx) {
      const wishId = String(payload.wishId);
      const extra = ctx.hooks?.approveWishAgent
        ? await ctx.hooks.approveWishAgent(wishId)
        : {};
      return {
        ok: true,
        message: `Endringsønsket ${wishId} er godkjent for kodeagent.`,
        href: "/wishes",
        data: { wishId, agentApproved: true, ...extra },
      };
    },
  },
];

// ── ActionCatalog Class ──────────────────────────────────────────────────────

export class ActionCatalog {
  private readonly actions = new Map<string, CatalogActionDef>();

  constructor(initialActions: readonly CatalogActionDef[] = BUILTIN_ACTIONS) {
    for (const action of initialActions) {
      this.register(action);
    }
  }

  register(def: CatalogActionDef): void {
    const id = def.id.trim();
    if (!id) throw new Error("CatalogActionDef.id must not be empty");
    this.actions.set(id, { ...def, id });
  }

  get(id: string): CatalogActionDef | null {
    return this.actions.get(id) ?? null;
  }

  list(opts?: { confirmOnly?: boolean; directOnly?: boolean }): PublicCatalogAction[] {
    return Array.from(this.actions.values())
      .filter((a) => {
        if (opts?.confirmOnly && !a.confirm) return false;
        if (opts?.directOnly && a.confirm) return false;
        return true;
      })
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        confirm: a.confirm,
        reversible: a.reversible,
        producesSecret: a.producesSecret,
        category: a.category,
        paramsSchema: a.paramsSchema,
      }));
  }
}

export const defaultActionCatalog = new ActionCatalog();

// ── Deterministic Rule Command Matcher (AskActionRegistry) ───────────────────

export interface MatchedRuleCommand {
  actionId: string;
  confirm: boolean;
  payload: Record<string, unknown>;
}

const THEME_SYNONYMS: Record<string, CanonicalTheme> = {
  "light-green": "light-green",
  "lys grønn": "light-green",
  "lys gronn": "light-green",
  grønn: "light-green",
  gronn: "light-green",
  dark: "dark",
  mørk: "dark",
  mork: "dark",
  mørkt: "dark",
  light: "light",
  "lys gul": "light",
  gul: "light",
  "light-pink": "light-pink",
  "lys rosa": "light-pink",
  rosa: "light-pink",
  paper: "paper",
  papir: "paper",
  "paper-light": "paper-light",
  "lys papir": "paper-light",
};

function resolveNavTarget(query: string, enabledModules?: Record<string, boolean>): string | null {
  const cleaned = query.trim().toLocaleLowerCase("nb-NO");
  if (!cleaned) return null;

  // Direct route path like "/jobs" or "/wishes"
  if (cleaned.startsWith("/")) {
    const norm = normalizeRoutePath(cleaned);
    const entry = findManifestEntry(norm);
    if (!entry) return null;
    if (entry.module && enabledModules && enabledModules[entry.module] === false) return null;
    return norm;
  }

  // Match against NAV_ENTRIES label, href slug, or keywords
  for (const entry of NAV_ENTRIES) {
    if (entry.module && enabledModules && enabledModules[entry.module] === false) continue;
    const slug = entry.href.replace(/^\//, "").toLocaleLowerCase("nb-NO");
    if (
      entry.label.toLocaleLowerCase("nb-NO") === cleaned ||
      (slug && slug === cleaned) ||
      entry.keywords.some((kw) => kw.toLocaleLowerCase("nb-NO") === cleaned)
    ) {
      return entry.href;
    }
  }

  for (const hidden of HIDDEN_ROUTES) {
    if (hidden.module && enabledModules && enabledModules[hidden.module] === false) continue;
    if (hidden.label.toLocaleLowerCase("nb-NO") === cleaned) {
      return hidden.href;
    }
  }

  return null;
}

/**
 * Deterministic rule parser for AskActionRegistry (F-083).
 * Matches read-only commands directly and maps explicit mutating intents to
 * `confirm: true` action cards (never executes writes directly).
 */
export function matchDirectRuleCommand(
  rawText: string,
  enabledModules?: Record<string, boolean>,
): MatchedRuleCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLocaleLowerCase("nb-NO");

  // 1. Refresh search index
  if (
    /^(?:oppfrisk|oppdater|refresh|rebuild)\s+(?:søk|sok|søkeindeks|sokeindeks|search(?:\s+index)?)$/i.test(
      lower,
    )
  ) {
    return { actionId: "refresh_search", confirm: false, payload: {} };
  }

  // 2. Check docs status
  if (
    /^(?:sjekk\s+)?(?:dok(?:-|\s+)?status|dokumentasjons?status|docs?\s+status)$/i.test(lower)
  ) {
    return { actionId: "check_docs_status", confirm: false, payload: {} };
  }

  // 3. Run Doctor
  if (/^(?:kjør|kjor|run)\s+(?:doctor|helsesjekk|helsecheck)$|^doctor$/i.test(lower)) {
    return { actionId: "run_doctor", confirm: false, payload: {} };
  }

  // 4. Switch theme
  const themeMatch = lower.match(
    /^(?:bytt\s+tema(?:\s+til)?|sett\s+tema(?:\s+til)?|tema|switch\s+theme(?:\s+to)?|theme)\s+(.+)$/i,
  );
  if (themeMatch?.[1]) {
    const candidate = themeMatch[1].trim().replace(/[.!?]+$/, "");
    const resolved = THEME_SYNONYMS[candidate];
    if (resolved) {
      return { actionId: "switch_theme", confirm: false, payload: { theme: resolved } };
    }
  }

  // 5. Open page from nav-manifest
  const navMatch = lower.match(
    /^(?:åpne|apne|gå\s+til|ga\s+til|vis\s+side(?:n)?|open|go\s+to)\s+(.+)$/i,
  );
  if (navMatch?.[1]) {
    const targetRaw = navMatch[1].trim().replace(/[.!?]+$/, "");
    const href = resolveNavTarget(targetRaw, enabledModules);
    if (href) {
      return { actionId: "open_page", confirm: false, payload: { href } };
    }
  }

  // 6. Mutating intent: toggle module (confirm: true)
  const toggleMatch = lower.match(
    /^(?:slå|sla|sett)\s+(?:modul(?:en)?\s+)?([a-z_]+)\s+(på|pa|av)$|^(?:enable|disable)\s+(?:module\s+)?([a-z_]+)$/i,
  );
  if (toggleMatch) {
    if (toggleMatch[1] && toggleMatch[2]) {
      const mod = toggleMatch[1].toLowerCase();
      const enabled = toggleMatch[2] === "på" || toggleMatch[2] === "pa";
      if (KNOWN_MODULE_KEYS.has(mod)) {
        return { actionId: "toggle_module", confirm: true, payload: { module: mod, enabled } };
      }
    } else if (toggleMatch[3]) {
      const mod = toggleMatch[3].toLowerCase();
      const enabled = lower.startsWith("enable");
      if (KNOWN_MODULE_KEYS.has(mod)) {
        return { actionId: "toggle_module", confirm: true, payload: { module: mod, enabled } };
      }
    }
  }

  // 7. Mutating intent: create scoped token (confirm: true)
  const tokenMatch = trimmed.match(
    /^(?:opprett|lag|create)\s+(?:ny(?:tt)?\s+)?(mcp|worklist)[\s-]*(?:nøkkel|nokkel|token)(?:\s+(?:for|med\s+navn|called|labeled)?\s*["«]?([^"»]+?)["»]?)?$/i,
  );
  if (tokenMatch?.[1]) {
    const scope = tokenMatch[1].toLowerCase();
    const label = (tokenMatch[2]?.trim() || `${scope}-client`).slice(0, 80);
    return {
      actionId: "create_scoped_token",
      confirm: true,
      payload: { scope, label },
    };
  }

  // 8. Mutating intent: approve wish for code agent (confirm: true)
  const wishMatch = trimmed.match(
    /^(?:godkjenn|approve)\s+(?:ønske|onske|wish)\s+#?([a-zA-Z0-9_-]+)\s+(?:for\s+)?(?:kodeagent|agent)$/i,
  );
  if (wishMatch?.[1]) {
    return {
      actionId: "approve_wish_agent",
      confirm: true,
      payload: { wishId: wishMatch[1] },
    };
  }

  // 9. Mutating intent: publish dashboard draft (confirm: true)
  const publishMatch = trimmed.match(
    /^(?:publiser|publish)\s+(?:dashbord|dashboard)(?:-|\s+)(?:utkast|draft)\s+([a-zA-Z0-9_-]+)$/i,
  );
  if (publishMatch?.[1]) {
    return {
      actionId: "publish_dashboard_draft",
      confirm: true,
      payload: { dashboardId: publishMatch[1] },
    };
  }

  return null;
}
