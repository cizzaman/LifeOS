import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChartGlyph,
  StatTile,
  VizCombo,
  VizHeatmap,
  VizMultiples,
  VizRanking,
  VizRing,
  VizScatter,
  VizSparkline,
  VizTooltipProvider,
  VizWaterfall,
  buildSparklineGeometry,
  computeVizTooltipPosition,
  computeWaterfallBars,
  prepareRingSlices,
  resolveHeatmapCellClass,
  type ChartGlyphKind,
} from "./index";
import { ChartGlyph as ReExportedChartGlyph } from "@/components/ui/illustrations";
import { StatTile as ChromeStatTile } from "@/components/ui/chrome";
import { UNICODE_MINUS } from "@/lib/charts/scale";

describe("VizTooltipProvider & computeVizTooltipPosition", () => {
  test("positions side=below 10px under anchor, right-aligned, clamped to 6px margin", () => {
    const pos = computeVizTooltipPosition(
      { top: 10, left: 900, right: 980, bottom: 40, width: 80, height: 30 },
      { width: 220, height: 80 },
      { side: "below", viewport: { width: 1000, height: 800 } }
    );
    expect(pos.placement).toBe("bottom");
    expect(pos.top).toBe(50);
    expect(pos.left).toBe(760);

    // Clamp left when anchor is near left edge
    const clamped = computeVizTooltipPosition(
      { top: 10, left: 10, right: 60, bottom: 40, width: 50, height: 30 },
      { width: 220, height: 80 },
      { side: "below", viewport: { width: 1000, height: 800 } }
    );
    expect(clamped.left).toBe(6);
  });

  test("positions side=auto with right -> left -> top -> bottom preference", () => {
    // Fits on right
    const right = computeVizTooltipPosition(
      { top: 200, left: 100, right: 160, bottom: 230, width: 60, height: 30 },
      { width: 200, height: 80 },
      { side: "auto", viewport: { width: 1000, height: 800 } }
    );
    expect(right.placement).toBe("right");
    expect(right.left).toBe(170);

    // Blocked on right -> falls back to left
    const left = computeVizTooltipPosition(
      { top: 200, left: 840, right: 980, bottom: 230, width: 140, height: 30 },
      { width: 200, height: 80 },
      { side: "auto", viewport: { width: 1000, height: 800 } }
    );
    expect(left.placement).toBe("left");
    expect(left.left).toBe(630);

    // Narrow viewport blocked left & right -> falls back to top
    const top = computeVizTooltipPosition(
      { top: 300, left: 60, right: 340, bottom: 330, width: 280, height: 30 },
      { width: 220, height: 80 },
      { side: "auto", viewport: { width: 390, height: 800 } }
    );
    expect(top.placement).toBe("top");
    expect(top.top).toBe(210);

    // Also blocked at top -> falls back to bottom
    const bottom = computeVizTooltipPosition(
      { top: 20, left: 60, right: 340, bottom: 50, width: 280, height: 30 },
      { width: 220, height: 80 },
      { side: "auto", viewport: { width: 390, height: 800 } }
    );
    expect(bottom.placement).toBe("bottom");
    expect(bottom.top).toBe(60);
  });

  test("followPointer flips at viewport edges and renders children cleanly", () => {
    const nearEdge = computeVizTooltipPosition(
      { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 },
      { width: 200, height: 80 },
      {
        followPointer: true,
        pointer: { x: 960, y: 770 },
        viewport: { width: 1000, height: 800 },
      }
    );
    expect(nearEdge.placement).toBe("pointer");
    expect(nearEdge.left).toBeLessThan(960);
    expect(nearEdge.top).toBeLessThan(770);

    const html = renderToStaticMarkup(
      <VizTooltipProvider>
        <div>Innhold</div>
      </VizTooltipProvider>
    );
    expect(html).toContain("Innhold");
  });
});

describe("VizSparkline", () => {
  test("renders empty, single point, and multi-point series with gap-end dots only", () => {
    const emptyHtml = renderToStaticMarkup(<VizSparkline values={[]} />);
    expect(emptyHtml).toContain("Ingen datapunkter");
    expect(emptyHtml).not.toContain("<path");

    const cleanGeom = buildSparklineGeometry([10, 14, 12, 18], 92, 24, true);
    expect(cleanGeom.segments).toHaveLength(1);
    expect(cleanGeom.gapEndDots).toHaveLength(0);

    const cleanHtml = renderToStaticMarkup(<VizSparkline values={[10, 14, 12, 18]} />);
    expect(cleanHtml).toContain('vector-effect="non-scaling-stroke"');
    expect(cleanHtml).not.toContain("data-gap-dot");

    const gapHtml = renderToStaticMarkup(
      <VizSparkline values={[-2, 4, null, 6, 8]} showZeroLine />
    );
    expect(gapHtml).toContain('data-gap-dot="true"');
    expect(gapHtml).toContain('stroke-dasharray="2 3"');

    const singleHtml = renderToStaticMarkup(<VizSparkline values={[5]} />);
    expect(singleHtml).toContain('data-gap-dot="true"');
  });
});

describe("VizRanking", () => {
  test("handles empty, single row, and >20 rows with pinned othersItem and threshold breaches", () => {
    const emptyHtml = renderToStaticMarkup(<VizRanking items={[]} />);
    expect(emptyHtml).toContain("Ingen data å rangere");

    const singleHtml = renderToStaticMarkup(
      <VizRanking items={[{ id: "a", label: "Alfa", value: 42 }]} unit="ms" />
    );
    expect(singleHtml).toContain("Alfa");
    expect(singleHtml).toContain("42");
    expect(singleHtml).not.toContain("Vis alle");

    const many = Array.from({ length: 24 }, (_, i) => ({
      id: `item-${i}`,
      label: `Tjeneste ${i + 1}`,
      value: 100 - i * 3,
      compare: 80,
    }));
    const manyHtml = renderToStaticMarkup(
      <VizRanking
        items={many}
        initialLimit={10}
        threshold={{ value: 85, label: "Mål" }}
        othersItem={{ id: "other", label: "Øvrige", value: 12 }}
      />
    );
    expect(manyHtml).toContain("Vis alle 24");
    expect(manyHtml).toContain('data-ranking-id="other"');
    expect(manyHtml).toContain('data-breach-count="5"');
    expect(manyHtml).not.toContain('data-ranking-id="item-15"');
  });

  test("formats change mode negative values with typographic Unicode minus", () => {
    const html = renderToStaticMarkup(
      <VizRanking
        mode="change"
        items={[
          { id: "up", label: "Opp", value: 12 },
          { id: "down", label: "Ned", value: -7.5 },
        ]}
      />
    );
    expect(html).toContain("+12");
    expect(html).toContain(`${UNICODE_MINUS}7.5`);
  });
});

describe("VizHeatmap", () => {
  test("handles empty, 1 row, and >20 rows with sticky header, missing cells, and diverging scale", () => {
    const emptyHtml = renderToStaticMarkup(<VizHeatmap rows={[]} cols={[]} values={[]} />);
    expect(emptyHtml).toContain("Ingen datapunkter");

    const singleHtml = renderToStaticMarkup(
      <VizHeatmap rows={["Rad 1"]} cols={["K1", "K2"]} values={[[10, null]]} />
    );
    expect(singleHtml).toContain('data-sticky-header="false"');
    expect(singleHtml).toContain("is-missing");

    const rows25 = Array.from({ length: 25 }, (_, i) => `Uke ${i + 1}`);
    const vals25 = rows25.map((_, i) => [i - 12, (i - 12) * 2, i === 0 ? null : i]);
    const stickyHtml = renderToStaticMarkup(
      <VizHeatmap
        rows={rows25}
        cols={["A", "B", "C"]}
        values={vals25}
        scale="diverging"
      />
    );
    expect(stickyHtml).toContain('data-sticky-header="true"');
    expect(stickyHtml).toContain("is-sticky-header");
    expect(stickyHtml).toContain("is-div-neg-");
    expect(stickyHtml).toContain("is-div-pos-");

    expect(resolveHeatmapCellClass(null, "sequential", [1, 2, 3, 4, 5, 6], 0)).toBe("is-missing");
    expect(resolveHeatmapCellClass(0, "diverging", [], 10)).toBe("is-div-mid");
  });
});

describe("VizMultiples", () => {
  test("handles empty, 1 series, and robust outlier clamping with triangle markers and footnote", () => {
    const emptyHtml = renderToStaticMarkup(<VizMultiples series={[]} />);
    expect(emptyHtml).toContain("Ingen serier");

    const baseline = Array.from({ length: 60 }, (_, i) => 10 + (i % 5));
    const html = renderToStaticMarkup(
      <VizMultiples
        sharedScale="robust"
        threshold={{ value: 13 }}
        series={[
          { id: "s1", label: "Normal", values: baseline, staleLabel: "2t siden" },
          { id: "s2", label: "Topp", values: [...baseline, 9999, -500] },
        ]}
      />
    );
    expect(html).toContain('data-outlier="high"');
    expect(html).toContain('data-outlier="low"');
    expect(html).toContain('data-outlier-footnote="true"');
    expect(html).toContain('data-stale-label="true"');
  });
});

describe("VizScatter, VizWaterfall, VizCombo, VizRing", () => {
  test("VizScatter renders empty, 1 point, and grouped points with outlined circles", () => {
    expect(renderToStaticMarkup(<VizScatter points={[]} />)).toContain("Ingen datapunkter");

    const html = renderToStaticMarkup(
      <VizScatter
        xLabel="Tid"
        yLabel="Verdi"
        points={[
          { id: "p1", label: "Punkt A", x: 10, y: 20, size: 5, group: "G1" },
          { id: "p2", label: "Punkt B", x: 30, y: 45, size: 12, group: "G2" },
        ]}
      />
    );
    expect(html).toContain("viz-scatter-point");
    expect(html).toContain("Punkt A");
    expect(html).toContain("Tid");
  });

  test("VizWaterfall computes cumulative bars and renders mobile summary list", () => {
    expect(renderToStaticMarkup(<VizWaterfall steps={[]} />)).toContain("Ingen steg");

    const steps = [
      { id: "s0", label: "Start", total: 100, kind: "start" as const },
      { id: "d1", label: "Inn", delta: 40, kind: "delta" as const },
      { id: "d2", label: "Ut", delta: -25, kind: "delta" as const },
      { id: "t1", label: "Sum", kind: "total" as const },
    ];
    const bars = computeWaterfallBars(steps);
    expect({ from: bars[1].from, to: bars[1].to }).toEqual({ from: 100, to: 140 });
    expect({ from: bars[2].from, to: bars[2].to }).toEqual({ from: 140, to: 115 });
    expect({ from: bars[3].from, to: bars[3].to }).toEqual({ from: 0, to: 115 });

    const html = renderToStaticMarkup(<VizWaterfall steps={steps} />);
    expect(html).toContain("viz-waterfall-bar");
    expect(html).toContain("is-summary");
    expect(html).toContain(`${UNICODE_MINUS}25`);
  });

  test("VizCombo handles empty, null breaks, dualAxis, and >20 items", () => {
    expect(
      renderToStaticMarkup(<VizCombo data={[]} barLabel="Antall" lineLabel="Snitt" />)
    ).toContain("Ingen datapunkter");

    const data = Array.from({ length: 24 }, (_, i) => ({
      label: `D${i + 1}`,
      bar: i * 5,
      line: i === 10 ? null : 20 + i,
    }));
    const html = renderToStaticMarkup(
      <VizCombo data={data} barLabel="Antall" lineLabel="Snitt" dualAxis />
    );
    expect(html).toContain('data-dual-axis-key="right"');
    expect(html).toContain("<circle");
    expect(html).toContain("Antall");
    expect(html).toContain("Snitt");
  });

  test("VizRing caps at max 7 slices by collapsing overflow into Øvrige", () => {
    expect(renderToStaticMarkup(<VizRing slices={[]} centerValue="0" />)).toContain(
      "Ingen fordeling"
    );

    const tenSlices = Array.from({ length: 10 }, (_, i) => ({
      id: `k-${i}`,
      label: `Kategori ${i + 1}`,
      value: 10 - i,
    }));
    const prepared = prepareRingSlices(tenSlices, 7);
    expect(prepared).toHaveLength(7);
    expect(prepared[6].label).toBe("Øvrige");

    const html = renderToStaticMarkup(
      <VizRing slices={tenSlices} centerValue="55" centerLabel="totalt" />
    );
    expect(html).toContain("Øvrige");
    expect(html).toContain("55");
    expect(html).toContain("totalt");
  });
});

describe("ChartGlyph & StatTile v2", () => {
  test("ChartGlyph renders all 10 kinds in sm (18x12) and md (32x20) and re-exports from illustrations", () => {
    expect(ReExportedChartGlyph).toBe(ChartGlyph);
    const kinds: ChartGlyphKind[] = [
      "rank",
      "line",
      "bar",
      "stacked",
      "heat",
      "table",
      "scatter",
      "waterfall",
      "ring",
      "figure",
    ];
    for (const kind of kinds) {
      const sm = renderToStaticMarkup(<ChartGlyph kind={kind} size="sm" />);
      expect(sm).toContain('width="18"');
      expect(sm).toContain('height="12"');
      expect(sm).toContain('stroke-width="1.5"');
      expect(sm).toContain('pathLength="1"');

      const md = renderToStaticMarkup(<ChartGlyph kind={kind} size="md" />);
      expect(md).toContain('width="32"');
      expect(md).toContain('height="20"');
    }
  });

  test("StatTile v2 preserves backward compatibility and adds delta, sparkline, and target", () => {
    expect(ChromeStatTile).toBe(StatTile);

    const legacy = renderToStaticMarkup(
      <StatTile label="Aktive" value={12} unit="stk" dim="ok" sub="Siste 24t" />
    );
    expect(legacy).toContain("Aktive");
    expect(legacy).toContain("12");
    expect(legacy).toContain("stk");

    const v2 = renderToStaticMarkup(
      <StatTile
        label="Responstid"
        value="48"
        unit="ms"
        delta={{ value: -6.5, direction: "down", tone: "good", label: "vs forrige uke" }}
        sparkline={[62, 58, 54, null, 48]}
        target={{ label: "Mål < 60 ms", value: 48, target: 60, met: true }}
      />
    );
    expect(v2).toContain(`${UNICODE_MINUS}6.5`);
    expect(v2).toContain("has-sparkline");
    expect(v2).toContain('role="progressbar"');
    expect(v2).toContain('data-target-met="true"');
  });
});
