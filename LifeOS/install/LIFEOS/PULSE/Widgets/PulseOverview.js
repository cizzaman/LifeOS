// Pulse-oversikt — Scriptable-widget for iPhone (Hjem- og låseskjerm).
// Leser kompakt sammendrag fra GET /api/mobile/summary over Tailscale.
// Oppsett: se README.md i denne mappen. Ingen hemmeligheter lagres på telefonen.

const PULSE_URL = args.widgetParameter || "https://your-tailnet-host.ts.net:31337";
const BASE_URL = String(PULSE_URL).replace(/\/+$/, "");

// Kanonisk mørk Pulse-palett: nøytral krom, farge bare på statusnøkler og stolper.
const BG = new Color("#111111");
const FG = new Color("#f0e8d8");
const MUTED = new Color("#98a8b3");
const LINE = new Color("#393835");
const OK = new Color("#22c55e");
const WARN = new Color("#f5c451");
const ERR = new Color("#f87171");
const PRIMARY = new Color("#3fb2c9");

function pctColor(pct) {
  if (pct === null || pct === undefined) return MUTED;
  if (pct >= 90) return ERR;
  if (pct >= 75) return WARN;
  return PRIMARY;
}

function statusColor(status, readOnly) {
  if (status !== "ok") return WARN;
  if (readOnly) return PRIMARY;
  return OK;
}

function formatCount(val) {
  return typeof val === "number" && Number.isFinite(val) ? String(val) : "—";
}

function formatPct(val) {
  return typeof val === "number" && Number.isFinite(val) ? `${Math.round(val)}%` : "—";
}

function drawStatusKey(color) {
  const ctx = new DrawContext();
  ctx.size = new Size(8, 8);
  ctx.opaque = false;
  ctx.respectScreenScale = true;
  ctx.setStrokeColor(color);
  ctx.setLineWidth(1.5);
  ctx.strokeRect(new Rect(1, 1, 6, 6));
  return ctx.getImage();
}

function drawBar(pct, width) {
  const safePct = typeof pct === "number" && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  const ctx = new DrawContext();
  ctx.size = new Size(width, 4);
  ctx.opaque = false;
  ctx.respectScreenScale = true;
  ctx.setFillColor(LINE);
  ctx.fillRect(new Rect(0, 0, width, 4));
  if (safePct > 0) {
    ctx.setFillColor(pctColor(safePct));
    ctx.fillRect(new Rect(0, 0, Math.max(2, Math.round((width * safePct) / 100)), 4));
  }
  return ctx.getImage();
}

function drawRule(width) {
  const ctx = new DrawContext();
  ctx.size = new Size(width, 1);
  ctx.opaque = false;
  ctx.respectScreenScale = true;
  ctx.setFillColor(LINE);
  ctx.fillRect(new Rect(0, 0, width, 1));
  return ctx.getImage();
}

async function fetchSummary() {
  const req = new Request(`${BASE_URL}/api/mobile/summary`);
  req.timeoutInterval = 10;
  req.headers = { Accept: "application/json" };
  return await req.loadJSON();
}

function renderAccessory(w, data) {
  const statusLabel = data.status === "ok" ? "OK" : "Degradert";
  const roSuffix = data.readOnly ? " · Lese" : "";
  const fiveH = formatPct(data.usage?.fiveHourPct);
  const sevenD = formatPct(data.usage?.sevenDayPct);
  const openW = formatCount(data.counts?.openWishes);
  const pendA = formatCount(data.counts?.pendingApprovals);

  const l1 = w.addText(`Pulse ${statusLabel}${roSuffix}`);
  l1.font = Font.mediumSystemFont(12);
  l1.textColor = FG;
  l1.lineLimit = 1;

  const l2 = w.addText(`AI 5t ${fiveH} · 7d ${sevenD}`);
  l2.font = Font.regularMonospacedSystemFont(12);
  l2.textColor = MUTED;
  l2.lineLimit = 1;

  const l3 = w.addText(`Ønsker ${openW} · Godkj. ${pendA}`);
  l3.font = Font.regularMonospacedSystemFont(12);
  l3.textColor = MUTED;
  l3.lineLimit = 1;
}

function addMetricCell(parent, label, value) {
  const col = parent.addStack();
  col.layoutVertically();
  const lbl = col.addText(label);
  lbl.font = Font.regularMonospacedSystemFont(12);
  lbl.textColor = MUTED;
  const val = col.addText(formatCount(value));
  val.font = Font.mediumSystemFont(15);
  val.textColor = FG;
}

function renderHome(w, data) {
  const isSmall = config.widgetFamily === "small";
  const width = isSmall ? 130 : 290;

  // Topplinje: statusnøkkel + status + aktive moduler
  const header = w.addStack();
  header.centerAlignContent();
  const keyImg = header.addImage(drawStatusKey(statusColor(data.status, data.readOnly)));
  keyImg.imageSize = new Size(8, 8);
  header.addSpacer(6);

  const titleText = data.readOnly
    ? "Pulse · Lesemodus"
    : data.status === "ok"
      ? "Pulse · Aktiv"
      : "Pulse · Degradert";
  const title = header.addText(titleText);
  title.font = Font.mediumSystemFont(13);
  title.textColor = FG;

  if (!isSmall) {
    header.addSpacer();
    const mods = header.addText(`${formatCount(data.activeModulesCount)} moduler`);
    mods.font = Font.regularMonospacedSystemFont(12);
    mods.textColor = MUTED;
  }

  w.addSpacer(6);
  w.addImage(drawRule(width));
  w.addSpacer(6);

  // Åpne oppgaver og godkjenninger
  const counts = data.counts || {};
  const countsRow = w.addStack();
  addMetricCell(countsRow, "Ønsker", counts.openWishes);
  countsRow.addSpacer();
  addMetricCell(countsRow, "Godkj.", counts.pendingApprovals);
  if (!isSmall) {
    countsRow.addSpacer();
    addMetricCell(countsRow, "Varsler", counts.unreadNotifications);
    countsRow.addSpacer();
    addMetricCell(countsRow, "Feil", counts.failingJobs);
  }

  w.addSpacer(8);

  // AI-grenser (5t / 7d)
  const fiveH = data.usage?.fiveHourPct ?? null;
  const sevenD = data.usage?.sevenDayPct ?? null;
  const aiRow = w.addStack();
  aiRow.centerAlignContent();
  const aiLbl = aiRow.addText(`AI 5t ${formatPct(fiveH)}`);
  aiLbl.font = Font.regularMonospacedSystemFont(12);
  aiLbl.textColor = FG;
  aiRow.addSpacer();
  const ai7d = aiRow.addText(`7d ${formatPct(sevenD)}`);
  ai7d.font = Font.regularMonospacedSystemFont(12);
  ai7d.textColor = MUTED;
  w.addSpacer(3);
  w.addImage(drawBar(fiveH !== null ? fiveH : sevenD, width));

  w.addSpacer(8);

  // Ferskhet + oppdatert tidspunkt
  const staleCount = data.freshness?.staleCount;
  const freshText =
    data.freshness?.ok
      ? "Fersk"
      : typeof staleCount === "number"
        ? `${staleCount} utdatert`
        : "Ferskhet ukjent";

  const footer = w.addStack();
  footer.centerAlignContent();
  const freshEl = footer.addText(freshText);
  freshEl.font = Font.regularMonospacedSystemFont(12);
  freshEl.textColor = data.freshness?.ok ? MUTED : WARN;

  if (!isSmall) {
    footer.addSpacer();
    const updated = new Date(data.updatedAt || Date.now()).toLocaleTimeString("nb-NO", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const ts = footer.addText(`Oppdatert ${updated}`);
    ts.font = Font.regularMonospacedSystemFont(12);
    ts.textColor = MUTED;
  }
}

const widget = new ListWidget();
widget.backgroundColor = BG;
widget.setPadding(12, 14, 12, 14);
widget.refreshAfterDate = new Date(Date.now() + 15 * 60_000);

try {
  const summary = await fetchSummary();
  if (config.widgetFamily && config.widgetFamily.startsWith("accessory")) {
    renderAccessory(widget, summary);
  } else {
    renderHome(widget, summary);
  }
} catch (_err) {
  const t = widget.addText("Pulse utilgjengelig");
  t.font = Font.mediumSystemFont(13);
  t.textColor = FG;
  widget.addSpacer(4);
  const hint = widget.addText("Sjekk Tailscale eller Parameter-URL.");
  hint.font = Font.systemFont(12);
  hint.textColor = MUTED;
}

if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentMedium();
}
Script.complete();
