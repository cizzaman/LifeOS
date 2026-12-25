/**
 * Shipped Read-Only Workshop Starter Modules (7) and Starter Templates (3) (`F-125`).
 *
 * Every starter module compiles cleanly via `workshop-compiler.ts` with 0
 * `CodeFindings`, imports strictly from `"workshop"` and `"kit"`, and uses
 * LifeOS CSS tokens (`var(--...)`) without hardcoded domain numbers.
 */

export interface StarterModuleDef {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly readonly: true;
  readonly version: 1;
  readonly defaultProps: Record<string, unknown>;
  readonly recipeMd: string;
  readonly code: string;
}

export interface WorkshopTemplateNode {
  id: string;
  type: "row" | "column" | "stack" | "block";
  size?: number;
  module?: string;
  title?: string;
  props?: Record<string, unknown>;
  children?: WorkshopTemplateNode[];
}

export interface WorkshopStarterTemplate {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly layout: WorkshopTemplateNode;
}

export const STARTER_MODULES: readonly StarterModuleDef[] = Object.freeze([
  {
    slug: "filters",
    name: "Filterlinje",
    description: "Periode- og søkefilter som sender oppdaterte valg til søskenblokker.",
    readonly: true,
    version: 1,
    defaultProps: {
      periods: ["7d", "30d", "90d", "ytd"],
      placeholder: "Filtrer visning...",
    },
    recipeMd: `# Filterlinje (filters)

Bruker \`ctx.emitFilter()\` til å synkronisere periode og søketekst mellom blokker i samme verksted.

## Props
- \`periods\`: liste over periodeknapper (\`7d\`, \`30d\`, \`90d\`, \`ytd\`)
- \`placeholder\`: ledetekst i søkefeltet
`,
    code: `import { defineBlock } from "workshop";
import { clear, h, tone } from "kit";

export default defineBlock<{ periods?: string[]; placeholder?: string }>({
  title: "Filterlinje",
  render(root, ctx) {
    clear(root);
    const periods = Array.isArray(ctx.props.periods) ? ctx.props.periods : ["7d", "30d", "90d", "ytd"];
    const bar = h("div", {
      style: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "8px",
        padding: "10px 12px",
        border: "1px solid " + tone("border"),
        borderRadius: "10px",
        background: tone("surface"),
      },
    });

    for (const period of periods) {
      const active = ctx.filters.period === period;
      bar.appendChild(
        h(
          "button",
          {
            type: "button",
            "aria-pressed": active ? "true" : "false",
            onClick: () => ctx.emitFilter({ period: period as "7d" | "30d" | "90d" | "ytd" }),
            style: {
              padding: "6px 10px",
              borderRadius: "8px",
              border: "1px solid " + (active ? tone("accent") : tone("border")),
              background: tone("surface"),
              color: tone("ink"),
              fontFamily: "var(--font-mono, monospace)",
              fontSize: "12px",
              fontWeight: active ? "500" : "400",
              cursor: "pointer",
            },
          },
          period,
        ),
      );
    }

    bar.appendChild(
      h("input", {
        type: "search",
        value: ctx.filters.search ?? "",
        placeholder: String(ctx.props.placeholder ?? "Filtrer..."),
        onInput: (ev: Event) => {
          const target = ev.target as HTMLInputElement | null;
          ctx.emitFilter({ search: target?.value ?? "" });
        },
        style: {
          flex: "1 1 180px",
          minWidth: "140px",
          padding: "6px 10px",
          borderRadius: "8px",
          border: "1px solid " + tone("border"),
          background: tone("surface"),
          color: tone("ink"),
          fontSize: "13px",
          fontWeight: "400",
        },
      }),
    );

    root.appendChild(bar);
  },
});
`,
  },
  {
    slug: "kpi",
    name: "Nøkkeltall",
    description: "Viser ett levende nøkkeltall fra en valgt Pulse-datakilde.",
    readonly: true,
    version: 1,
    defaultProps: {
      source: "pulse.health",
      metricKey: "status",
      label: "Systemstatus",
      tone: "ok",
      sensitive: false,
    },
    recipeMd: `# Nøkkeltall (kpi)

Henter én live Pulse-datakilde via \`ctx.fetchData()\` og tegner en flat \`kit.kpi()\`-flis.

## Props
- \`source\`: tillatt Pulse-datakilde (f.eks. \`pulse.health\`, \`pulse.wishes\`, \`pulse.jobs\`)
- \`metricKey\`: nøkkel i \`metrics\`-objektet fra kilden
- \`label\`: synlig etikett
- \`tone\`: semantisk fargenøkkel (\`ok\`, \`warn\`, \`err\`, \`accent\`, \`viz-1\`..\`viz-8\`)
`,
    code: `import { defineBlock, type AllowedDataSource } from "workshop";
import { clear, kpi, type KitTone } from "kit";

export default defineBlock<{
  source?: AllowedDataSource;
  metricKey?: string;
  label?: string;
  tone?: KitTone;
  sensitive?: boolean;
}>({
  title: "Nøkkeltall",
  async render(root, ctx) {
    clear(root);
    const source = ctx.props.source ?? "pulse.health";
    const results = await ctx.fetchData([{ id: "main", source }]);
    const first = results[0];
    const key = String(ctx.props.metricKey ?? "status");
    const rawVal = first?.metrics ? first.metrics[key] : undefined;
    const displayVal = rawVal === undefined || rawVal === null ? "—" : String(rawVal);
    root.appendChild(
      kpi({
        label: String(ctx.props.label ?? source),
        value: displayVal,
        tone: ctx.props.tone ?? "accent",
        hint: first?.available ? "Oppdatert " + first.fetchedAt.slice(0, 16) : "Ingen data tilgjengelig ennå",
        sensitive: Boolean(ctx.props.sensitive),
      }),
    );
  },
});
`,
  },
  {
    slug: "kpi-row",
    name: "Nøkkeltall-rad",
    description: "Horisontal rad med flere nøkkeltall hentet i ett felles datakall.",
    readonly: true,
    version: 1,
    defaultProps: {
      items: [
        { source: "pulse.health", metricKey: "status", label: "Pulse", tone: "ok" },
        { source: "pulse.wishes", metricKey: "openCount", label: "Åpne ønsker", tone: "viz-1" },
        { source: "pulse.jobs", metricKey: "failed24h", label: "Feilede jobber (24t)", tone: "warn" },
      ],
    },
    recipeMd: `# Nøkkeltall-rad (kpi-row)

Henter flere Pulse-datakilder i ett batch-kall (inntil 12 kilder) og rendrer dem i et fleksibelt rutenett.
`,
    code: `import { defineBlock, type AllowedDataSource } from "workshop";
import { clear, h, kpi, type KitTone } from "kit";

interface KpiItem {
  source: AllowedDataSource;
  metricKey: string;
  label: string;
  tone?: KitTone;
  sensitive?: boolean;
}

export default defineBlock<{ items?: KpiItem[] }>({
  title: "Nøkkeltall-rad",
  async render(root, ctx) {
    clear(root);
    const items = Array.isArray(ctx.props.items) ? ctx.props.items.slice(0, 12) : [];
    const responses = items.length > 0
      ? await ctx.fetchData(items.map((item, idx) => ({ id: "k" + idx, source: item.source })))
      : [];

    const grid = h("div", {
      style: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
        gap: "10px",
      },
    });

    items.forEach((item, idx) => {
      const res = responses[idx];
      const val = res?.metrics ? res.metrics[item.metricKey] : undefined;
      grid.appendChild(
        kpi({
          label: item.label,
          value: val === undefined || val === null ? "—" : String(val),
          tone: item.tone ?? "accent",
          sensitive: Boolean(item.sensitive),
        }),
      );
    });

    root.appendChild(grid);
  },
});
`,
  },
  {
    slug: "chart",
    name: "Søylediagram",
    description: "Skalerbart SVG-søylediagram med omrissede merker i kanoniske --viz-tokens.",
    readonly: true,
    version: 1,
    defaultProps: {
      source: "pulse.traffic",
      labelKey: "label",
      valueKey: "value",
      title: "Aktivitet",
      tone: "viz-1",
    },
    recipeMd: `# Søylediagram (chart)

Tegner et responsivt SVG-diagram via \`kit.svg()\` uten hardkodede hex-farger.
`,
    code: `import { defineBlock, type AllowedDataSource } from "workshop";
import { clear, h, svg, tone, type KitTone } from "kit";

export default defineBlock<{
  source?: AllowedDataSource;
  labelKey?: string;
  valueKey?: string;
  title?: string;
  tone?: KitTone;
}>({
  title: "Søylediagram",
  async render(root, ctx) {
    clear(root);
    const source = ctx.props.source ?? "pulse.traffic";
    const [res] = await ctx.fetchData([{ id: "series", source }]);
    const rows = Array.isArray(res?.rows) ? res.rows.slice(0, 24) : [];
    const labelKey = String(ctx.props.labelKey ?? "label");
    const valueKey = String(ctx.props.valueKey ?? "value");
    const color = tone(ctx.props.tone ?? "viz-1");

    const card = h("div", {
      style: {
        border: "1px solid " + tone("border"),
        borderRadius: "10px",
        padding: "12px 14px",
        background: tone("surface"),
      },
    });
    card.appendChild(
      h("div", { style: { fontSize: "14px", fontWeight: "500", marginBottom: "8px", color: tone("ink") } }, String(ctx.props.title ?? source)),
    );

    if (rows.length === 0) {
      card.appendChild(
        h("div", { style: { fontSize: "13px", fontWeight: "400", color: tone("muted") } }, "Ingen datapunkter fra kilden ennå."),
      );
      root.appendChild(card);
      return;
    }

    const values = rows.map((r) => Number(r[valueKey] ?? 0)).map((n) => (Number.isFinite(n) ? Math.max(0, n) : 0));
    const maxVal = Math.max(1, ...values);
    const width = 480;
    const height = 160;
    const barGap = 6;
    const barW = Math.max(8, Math.min(24, Math.floor((width - 24) / rows.length) - barGap));

    const chartSvg = svg("svg", {
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": String(ctx.props.title ?? source),
      style: { width: "100%", height: "auto", display: "block" },
    });

    rows.forEach((row, i) => {
      const v = values[i] ?? 0;
      const barH = Math.max(2, Math.round((v / maxVal) * (height - 34)));
      const x = 12 + i * (barW + barGap);
      const y = height - 22 - barH;
      chartSvg.appendChild(
        svg("rect", {
          x: String(x),
          y: String(y),
          width: String(barW),
          height: String(barH),
          rx: "2",
          fill: color,
          "fill-opacity": "0.22",
          stroke: color,
          "stroke-width": "1.5",
        }),
      );
      chartSvg.appendChild(
        svg(
          "text",
          {
            x: String(x + Math.floor(barW / 2)),
            y: String(height - 6),
            "text-anchor": "middle",
            fill: tone("muted"),
            style: { fontSize: "12px", fontWeight: "400" },
          },
          String(row[labelKey] ?? "").slice(0, 8),
        ),
      );
    });

    card.appendChild(chartSvg);
    root.appendChild(card);
  },
});
`,
  },
  {
    slug: "table",
    name: "Datatabell",
    description: "Ryddig, tekstbrytende datatabell koblet til en live Pulse-datakilde.",
    readonly: true,
    version: 1,
    defaultProps: {
      source: "pulse.jobs",
      title: "Siste kjøringer",
      columns: [
        { key: "label", label: "Navn" },
        { key: "status", label: "Status" },
        { key: "value", label: "Verdi", align: "right" },
      ],
    },
    recipeMd: `# Datatabell (table)

Viser rader fra en live Pulse-datakilde gjennom \`kit.table()\` med ren \`textContent\`-rendring og full tekstbryting.
`,
    code: `import { defineBlock, type AllowedDataSource } from "workshop";
import { clear, h, table, tone, type KitTableColumn } from "kit";

export default defineBlock<{
  source?: AllowedDataSource;
  title?: string;
  columns?: KitTableColumn[];
}>({
  title: "Datatabell",
  async render(root, ctx) {
    clear(root);
    const source = ctx.props.source ?? "pulse.jobs";
    const [res] = await ctx.fetchData([{ id: "rows", source }]);
    const rows = Array.isArray(res?.rows) ? res.rows : [];
    const columns: KitTableColumn[] = Array.isArray(ctx.props.columns) && ctx.props.columns.length > 0
      ? ctx.props.columns
      : [
          { key: "label", label: "Element" },
          { key: "value", label: "Verdi", align: "right" },
        ];

    const wrap = h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } });
    if (ctx.props.title) {
      wrap.appendChild(
        h("div", { style: { fontSize: "14px", fontWeight: "500", color: tone("ink") } }, String(ctx.props.title)),
      );
    }
    wrap.appendChild(table({ columns, rows, emptyText: "Ingen rader fra " + source + "." }));
    root.appendChild(wrap);
  },
});
`,
  },
  {
    slug: "markdown",
    name: "Notat (Markdown)",
    description: "Sikker notatblokk som rendrer ren Markdown uten innerHTML.",
    readonly: true,
    version: 1,
    defaultProps: {
      content: "## Arbeidsnotat\n\nSkriv egne observasjoner eller mål her.",
    },
    recipeMd: `# Notat (markdown)

Rendrer ren Markdown-tekst sikkert gjennom \`kit.markdown()\` (utelukkende \`createElement\` og \`textContent\`).
`,
    code: `import { defineBlock } from "workshop";
import { clear, h, markdown, tone } from "kit";

export default defineBlock<{ content?: string }>({
  title: "Notat",
  render(root, ctx) {
    clear(root);
    const box = h("div", {
      style: {
        border: "1px solid " + tone("border"),
        borderRadius: "10px",
        padding: "14px",
        background: tone("surface"),
      },
    });
    box.appendChild(markdown(String(ctx.props.content ?? "")));
    root.appendChild(box);
  },
});
`,
  },
  {
    slug: "ranking",
    name: "Rangering",
    description: "Horisontal rangering med omrissede andelsstolper fra en live datakilde.",
    readonly: true,
    version: 1,
    defaultProps: {
      source: "pulse.work",
      labelKey: "label",
      valueKey: "value",
      title: "Rangering",
      tone: "viz-2",
    },
    recipeMd: `# Rangering (ranking)

Sorterer rader synkende og viser omrissede andelsstolper i kanonisk \`--viz-*\`-farge.
`,
    code: `import { defineBlock, type AllowedDataSource } from "workshop";
import { clear, h, tone, type KitTone } from "kit";

export default defineBlock<{
  source?: AllowedDataSource;
  labelKey?: string;
  valueKey?: string;
  title?: string;
  tone?: KitTone;
}>({
  title: "Rangering",
  async render(root, ctx) {
    clear(root);
    const source = ctx.props.source ?? "pulse.work";
    const [res] = await ctx.fetchData([{ id: "rank", source }]);
    const rows = Array.isArray(res?.rows) ? res.rows.slice(0, 12) : [];
    const labelKey = String(ctx.props.labelKey ?? "label");
    const valueKey = String(ctx.props.valueKey ?? "value");
    const accent = tone(ctx.props.tone ?? "viz-2");

    const card = h("div", {
      style: {
        border: "1px solid " + tone("border"),
        borderRadius: "10px",
        padding: "12px 14px",
        background: tone("surface"),
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      },
    });
    card.appendChild(
      h("div", { style: { fontSize: "14px", fontWeight: "500", color: tone("ink") } }, String(ctx.props.title ?? source)),
    );

    if (rows.length === 0) {
      card.appendChild(
        h("div", { style: { fontSize: "13px", fontWeight: "400", color: tone("muted") } }, "Ingen rangeringsdata tilgjengelig."),
      );
      root.appendChild(card);
      return;
    }

    const sorted = [...rows].sort((a, b) => Number(b[valueKey] ?? 0) - Number(a[valueKey] ?? 0));
    const maxVal = Math.max(1, ...sorted.map((r) => Math.max(0, Number(r[valueKey] ?? 0) || 0)));

    for (const row of sorted) {
      const val = Math.max(0, Number(row[valueKey] ?? 0) || 0);
      const pct = Math.round((val / maxVal) * 100);
      const item = h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } });
      item.appendChild(
        h(
          "div",
          {
            style: {
              display: "flex",
              justifyContent: "space-between",
              gap: "8px",
              fontSize: "13px",
              fontWeight: "400",
              color: tone("ink"),
            },
          },
          h("span", null, String(row[labelKey] ?? "—")),
          h("span", { style: { fontFamily: "var(--font-mono, monospace)", fontSize: "12px" } }, String(val)),
        ),
      );
      const track = h("div", {
        style: {
          height: "8px",
          borderRadius: "4px",
          border: "1px solid " + tone("border"),
          background: tone("surface"),
          overflow: "hidden",
        },
      });
      track.appendChild(
        h("div", {
          style: {
            width: pct + "%",
            height: "100%",
            background: accent,
            opacity: "0.35",
            borderRight: "2px solid " + accent,
          },
        }),
      );
      item.appendChild(track);
      card.appendChild(item);
    }

    root.appendChild(card);
  },
});
`,
  },
]);

export const WORKSHOP_STARTER_TEMPLATES: readonly WorkshopStarterTemplate[] = Object.freeze([
  {
    id: "operations-overview",
    title: "Driftsoversikt",
    description: "Filterlinje, nøkkeltall-rad, søylediagram og tabell koblet til live Pulse-data.",
    layout: {
      id: "root",
      type: "column",
      children: [
        {
          id: "blk-filters",
          type: "block",
          module: "filters",
          title: "Filter",
          props: { periods: ["7d", "30d", "90d", "ytd"] },
        },
        {
          id: "blk-kpis",
          type: "block",
          module: "kpi-row",
          title: "Status",
          props: {
            items: [
              { source: "pulse.health", metricKey: "status", label: "Pulse", tone: "ok" },
              { source: "pulse.wishes", metricKey: "openCount", label: "Åpne ønsker", tone: "viz-1" },
              { source: "pulse.jobs", metricKey: "failed24h", label: "Feilede jobber", tone: "warn" },
            ],
          },
        },
        {
          id: "row-main",
          type: "row",
          children: [
            {
              id: "blk-chart",
              type: "block",
              module: "chart",
              title: "Trafikk",
              size: 1,
              props: { source: "pulse.traffic", title: "Trafikk per dag" },
            },
            {
              id: "blk-table",
              type: "block",
              module: "table",
              title: "Jobber",
              size: 1,
              props: { source: "pulse.jobs", title: "Siste jobbkjøringer" },
            },
          ],
        },
      ],
    },
  },
  {
    id: "focus-brief",
    title: "Daglig fokus",
    description: "Kompakt verksted med nøkkeltall, notatblokk og rangering over arbeid og mål.",
    layout: {
      id: "root",
      type: "column",
      children: [
        {
          id: "row-top",
          type: "row",
          children: [
            {
              id: "blk-kpi",
              type: "block",
              module: "kpi",
              title: "Ferskhet",
              size: 1,
              props: { source: "pulse.freshness", metricKey: "status", label: "Ferskhet", tone: "ok" },
            },
            {
              id: "blk-note",
              type: "block",
              module: "markdown",
              title: "Notat",
              size: 2,
              props: { content: "## Fokus i dag\n\n- Gjennomgå åpne oppgaver\n- Verifiser systemferskhet" },
            },
          ],
        },
        {
          id: "blk-rank",
          type: "block",
          module: "ranking",
          title: "Arbeidsoversikt",
          props: { source: "pulse.work", title: "Aktive spor" },
        },
      ],
    },
  },
  {
    id: "blank-canvas",
    title: "Tomt verksted",
    description: "Rent utgangspunkt uten blokker, klart for egne moduler og oppsett.",
    layout: {
      id: "root",
      type: "column",
      children: [],
    },
  },
]);

export function findStarterModule(slug: string): StarterModuleDef | undefined {
  return STARTER_MODULES.find((m) => m.slug === slug);
}

export function findWorkshopTemplate(id: string): WorkshopStarterTemplate | undefined {
  return WORKSHOP_STARTER_TEMPLATES.find((t) => t.id === id);
}

export function buildClonedModuleRecipe(
  source: { slug: string; name: string; recipeMd?: string | null },
  newSlug: string,
  newName: string,
): string {
  const baseBody = (source.recipeMd ?? "").trim();
  const header = `# ${newName} (${newSlug})\n\nKlonet fra \`${source.slug}\`. Denne brukermodulen kan redigeres fritt og kompileres med \`Bun.Transpiler\` + \`CodeFindings\`.\n`;
  if (!baseBody) return header;
  return `${header}\n---\n\n${baseBody}\n`;
}
