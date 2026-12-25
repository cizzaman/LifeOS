"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import * as d3 from "d3";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import type { ExportColumn } from "@/lib/export";
import { useTheme, cssVar } from "@/lib/theme";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  TabBar,
  Pill,
  Marker,
  EmptyState,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface TravelVisit {
  id: number;
  place_id: number;
  visit_key: string;
  arrival_date: string;
  departure_date: string | null;
  title: string;
  purpose: string | null;
  training_focus: string | null;
  notes: string | null;
}

interface TravelPlace {
  id: number;
  place_key: string;
  label: string;
  country_code: string | null;
  country_name: string | null;
  region: string | null;
  city: string | null;
  latitude: number;
  longitude: number;
  place_type: string;
  status: string;
  first_seen_date: string | null;
  last_seen_date: string | null;
  notes: string | null;
  visits: TravelVisit[];
  aliases: string[];
}

interface TravelPayload {
  available: boolean;
  updatedAt: string | null;
  stats: {
    places: number;
    visitedPlaces: number;
    wishlistPlaces: number;
    countries: number;
    visits: number;
    visitedCountryCodes: string[];
    wishlistCountryCodes: string[];
  };
  places: TravelPlace[];
  visits: TravelVisit[];
}

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Data source",
    body: "Reads places and visits from USER/TRAVEL/travel.json (outside the public fork) and renders boundaries from Natural Earth 1:110m countries.geojson.",
    mono: "GET /api/travel · /travel/countries.geojson",
  },
  {
    heading: "Map projections",
    body: "Switch between Natural Earth flat atlas and interactive Orthographic 3D globe (drag to rotate). Theme colors resolve live from CSS tokens.",
  },
];

function flagEmoji(code: string | null): string {
  if (!code || code.length !== 2) return "";
  const upper = code.toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return "";
  return String.fromCodePoint(...[...upper].map((c) => 127397 + c.charCodeAt(0)));
}

function placeIsVisited(p: TravelPlace): boolean {
  if (p.status === "visited" || p.status === "home" || p.status === "lived") return true;
  const today = new Date().toISOString().slice(0, 10);
  return p.visits.some((v) => v.arrival_date && v.arrival_date <= today);
}

function statusLabel(p: TravelPlace): string {
  if (p.status === "home") return "Home";
  if (p.status === "lived") return "Lived";
  if (placeIsVisited(p)) return "Visited";
  if (p.status === "planned") return "Planned";
  if (p.status === "candidate") return "Wishlist";
  return p.status;
}

export default function TravelPage() {
  const theme = useTheme();
  const [data, setData] = useState<TravelPayload | null>(null);
  const [geo, setGeo] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"atlas" | "globe" | "table">("atlas");
  const [filter, setFilter] = useState<"all" | "visited" | "wishlist">("all");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [rotation, setRotation] = useState<[number, number, number]>([-15, -25, 0]);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; rot: [number, number, number] } | null>(null);

  useEffect(() => {
    Promise.all([
      fetch("/api/travel", { cache: "no-store" }).then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)),
      ),
      fetch("/travel/countries.geojson").then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(`GeoJSON HTTP ${r.status}`)),
      ),
    ])
      .then(([travelJson, geoJson]: [TravelPayload, any]) => {
        setData(travelJson);
        setGeo(geoJson);
        if (travelJson.places.length) setSelectedKey(travelJson.places[0].place_key);
      })
      .catch((e) => setError(String(e)));
  }, []);

  const filteredPlaces = useMemo(() => {
    const places = data?.places ?? [];
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return places.filter((p) => {
      const visited = placeIsVisited(p);
      if (filter === "visited" && !visited) return false;
      if (filter === "wishlist" && visited) return false;
      if (!terms.length) return true;
      const hay = [p.label, p.city, p.country_name, p.country_code, p.region, ...p.aliases]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [data, filter, query]);

  const selected = useMemo(
    () => (data?.places ?? []).find((p) => p.place_key === selectedKey) ?? filteredPlaces[0] ?? null,
    [data, selectedKey, filteredPlaces],
  );

  // Draw D3 map / 3D orthographic globe whenever data, view, selection, rotation, or theme changes.
  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl || !geo || !data || view === "table") return;

    const width = 960;
    const height = 480;
    const svg = d3.select(svgEl);
    svg.selectAll("*").remove();

    const bg = cssVar("--surface", "var(--surface)");
    const ocean = cssVar("--surface-subtle", "var(--surface-subtle)");
    const land = cssVar("--surface-2", "var(--surface-2)");
    const border = cssVar("--border", "var(--border)");
    const primary = cssVar("--primary", "var(--primary)");
    const primarySoft = cssVar("--primary-soft", "var(--primary-soft)");
    const warn = cssVar("--warn", "var(--warn)");
    const ink = cssVar("--ink", "var(--ink)");

    const projection =
      view === "globe"
        ? d3
            .geoOrthographic()
            .scale(215)
            .translate([width / 2, height / 2])
            .rotate(rotation)
            .clipAngle(90)
        : d3.geoNaturalEarth1().fitExtent(
            [
              [16, 16],
              [width - 16, height - 16],
            ],
            geo,
          );

    const path = d3.geoPath(projection);
    const visitedCodes = new Set(data.stats.visitedCountryCodes);
    const wishlistCodes = new Set(data.stats.wishlistCountryCodes);

    if (view === "globe") {
      svg
        .append("path")
        .datum({ type: "Sphere" } as any)
        .attr("d", path as any)
        .attr("fill", ocean)
        .attr("stroke", border)
        .attr("stroke-width", 1);

      svg
        .append("path")
        .datum(d3.geoGraticule10())
        .attr("d", path as any)
        .attr("fill", "none")
        .attr("stroke", border)
        .attr("stroke-opacity", 0.35)
        .attr("stroke-width", 0.5);
    } else {
      svg.append("rect").attr("width", width).attr("height", height).attr("fill", ocean).attr("rx", 8);
    }

    svg
      .append("g")
      .selectAll("path")
      .data(geo.features ?? [])
      .join("path")
      .attr("d", path as any)
      .attr("fill", (d: any) => {
        const code = String(d?.properties?.iso_a2 || d?.properties?.ISO_A2 || d?.properties?.code || "").toUpperCase();
        if (visitedCodes.has(code)) return primarySoft;
        if (wishlistCodes.has(code)) return "color-mix(in srgb, var(--warn) 18%, var(--surface))";
        return land;
      })
      .attr("stroke", (d: any) => {
        const code = String(d?.properties?.iso_a2 || d?.properties?.ISO_A2 || d?.properties?.code || "").toUpperCase();
        if (visitedCodes.has(code)) return primary;
        if (wishlistCodes.has(code)) return warn;
        return border;
      })
      .attr("stroke-width", (d: any) => {
        const code = String(d?.properties?.iso_a2 || d?.properties?.ISO_A2 || d?.properties?.code || "").toUpperCase();
        return visitedCodes.has(code) || wishlistCodes.has(code) ? 1 : 0.6;
      });

    // Plot places
    const pins = svg.append("g");
    for (const place of filteredPlaces) {
      if (view === "globe") {
        const dist = d3.geoDistance([place.longitude, place.latitude], [-rotation[0], -rotation[1]]);
        if (dist > Math.PI / 2) continue;
      }
      const pt = projection([place.longitude, place.latitude]);
      if (!pt) continue;
      const visited = placeIsVisited(place);
      const isSelected = selected?.place_key === place.place_key;
      const g = pins
        .append("g")
        .attr("transform", `translate(${pt[0]},${pt[1]})`)
        .style("cursor", "pointer")
        .on("click", () => setSelectedKey(place.place_key));

      if (isSelected) {
        g.append("circle")
          .attr("r", 9)
          .attr("fill", "none")
          .attr("stroke", visited ? primary : warn)
          .attr("stroke-width", 1.5);
      }
      g.append("circle")
        .attr("r", isSelected ? 5 : 4)
        .attr("fill", visited ? primary : warn)
        .attr("stroke", bg)
        .attr("stroke-width", 1.5);

      if (isSelected) {
        g.append("text")
          .attr("x", 10)
          .attr("y", 4)
          .attr("fill", ink)
          .attr("font-size", 12)
          .attr("font-weight", 500)
          .text(place.label);
      }
    }
  }, [geo, data, filteredPlaces, selected, view, rotation, theme]);

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (view !== "globe") return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, rot: rotation };
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.x;
    const dy = e.clientY - dragRef.current.y;
    setRotation([
      dragRef.current.rot[0] + dx * 0.35,
      Math.max(-80, Math.min(80, dragRef.current.rot[1] - dy * 0.35)),
      0,
    ]);
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  const placeColumns = useMemo<DataTableColumn<TravelPlace>[]>(
    () => [
      {
        id: "label",
        label: "Place",
        sortType: "text",
        sortValue: (row) => row.label,
        exportValue: (row) => row.label,
        render: (row) => (
          <span className="text-[13px] font-medium text-ink-1">
            {flagEmoji(row.country_code)} {row.label}
          </span>
        ),
      },
      {
        id: "country",
        label: "Country",
        sortType: "text",
        sortValue: (row) => row.country_name || row.country_code || "",
        exportValue: (row) => row.country_name || row.country_code || "",
        render: (row) => (
          <span className="text-[13px] text-ink-2">
            {[row.region, row.country_name || row.country_code].filter(Boolean).join(", ") || "—"}
          </span>
        ),
      },
      {
        id: "status",
        label: "Status",
        sortType: "text",
        sortValue: (row) => statusLabel(row),
        exportValue: (row) => statusLabel(row),
        render: (row) => (
          <Pill dim={placeIsVisited(row) ? "ok" : "warn"}>{statusLabel(row)}</Pill>
        ),
      },
      {
        id: "visits",
        label: "Visits",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.visits.length,
        exportValue: (row) => row.visits.length,
        render: (row) => <span className="mono text-[12px] text-ink-2 tabular-nums">{row.visits.length}</span>,
      },
      {
        id: "last_seen_date",
        label: "Last visit",
        align: "right",
        sortType: "date",
        sortValue: (row) => row.last_seen_date ?? row.first_seen_date ?? null,
        exportValue: (row) => row.last_seen_date ?? row.first_seen_date ?? "",
        render: (row) => (
          <span className="mono text-[12px] text-ink-3">
            {row.last_seen_date || row.first_seen_date || "—"}
          </span>
        ),
      },
    ],
    [],
  );

  const exportColumns = useMemo<ExportColumn<TravelPlace>[]>(
    () => [
      { key: "label", label: "Place" },
      { key: "country_name", label: "Country", get: (r) => r.country_name ?? r.country_code ?? "" },
      { key: "region", label: "Region", get: (r) => r.region ?? "" },
      { key: "status", label: "Status", get: (r) => statusLabel(r) },
      { key: "visits", label: "Visits", get: (r) => r.visits.length },
      { key: "first_seen_date", label: "First Seen", get: (r) => r.first_seen_date ?? "" },
      { key: "last_seen_date", label: "Last Seen", get: (r) => r.last_seen_date ?? "" },
      { key: "latitude", label: "Latitude" },
      { key: "longitude", label: "Longitude" },
    ],
    [],
  );

  return (
    <PageShell>
      <PageHeader
        art="travel"
        title="Travel Map"
        subtitle="Visited places, planned trips, and country atlas."
        help="Switch between the Natural Earth flat map, interactive 3D globe (drag to rotate), and sortable table. Select any pin or row to inspect visits."
        techTitle="Travel Map — World Atlas & 3D Globe"
        techEyebrow="Personal Travel Atlas"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <TabBar
              tabs={[
                { id: "atlas", label: "Atlas" },
                { id: "globe", label: "3D Globe" },
                { id: "table", label: "Table" },
              ]}
              active={view}
              onChange={setView}
            />
            <ExportMenu
              filename="lifeos-travel-places"
              title="Travel Map Places"
              filters={{ filter, query }}
              columns={exportColumns}
              rows={filteredPlaces}
              label="Export"
            />
          </div>
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Failed to load travel map: {error}
            </p>
            <ReportIssueLink fromPath="/travel" errorTitle={`Travel map load failed: ${error}`} />
          </div>
        </Panel>
      )}

      {data && !data.available && (
        <EmptyState
          title="No travel data found"
          hint="Place travel.json in ~/.claude/LIFEOS/USER/TRAVEL/travel.json."
        />
      )}

      {data && data.available && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatTile label="Countries visited" value={data.stats.countries} dim="blue" />
            <StatTile label="Visited places" value={data.stats.visitedPlaces} dim="ok" />
            <StatTile label="Planned / wishlist" value={data.stats.wishlistPlaces} dim="warn" />
            <StatTile label="Visits logged" value={data.stats.visits} />
          </div>

          {view === "table" ? (
            <Panel>
              <PanelHeader
                title="All places"
                meta={`${filteredPlaces.length} places shown`}
              />
              <DataTable
                columns={placeColumns}
                rows={filteredPlaces}
                rowKey={(row) => row.place_key}
                getRowLabel={(row) => row.label}
                onRowClick={(row) => setSelectedKey(row.place_key)}
                defaultSort={{ columnId: "visits", direction: "desc" }}
                exportFilename="lifeos-travel-places"
                emptyLabel="No matching travel places."
                ariaLabel="Travel places table"
              />
            </Panel>
          ) : (
            <Panel>
              <PanelHeader
                title={view === "globe" ? "3D Globe" : "World Atlas"}
                meta={view === "globe" ? "Drag to rotate" : `${filteredPlaces.length} places shown`}
                actions={
                  <div className="flex items-center gap-3 mono text-[12px] text-ink-2">
                    <span className="inline-flex items-center gap-1.5">
                      <Marker dim="blue" filled /> Visited
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <Marker dim="warn" filled /> Planned / wishlist
                    </span>
                  </div>
                }
              />
              <svg
                ref={svgRef}
                viewBox="0 0 960 480"
                className={`w-full h-auto rounded-[10px] border border-line-1 select-none ${
                  view === "globe" ? "cursor-grab active:cursor-grabbing" : ""
                }`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={onPointerUp}
              />
            </Panel>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-[360px_minmax(0,1fr)] gap-5 items-start">
            <Panel>
              <PanelHeader title="Places" meta={`${filteredPlaces.length}`} />
              <div className="flex flex-col gap-2.5 mb-3 print-hidden">
                <input
                  type="search"
                  data-page-search=""
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search places or countries…"
                  aria-label="Search places"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                />
                <TabBar
                  tabs={[
                    { id: "all", label: "All" },
                    { id: "visited", label: "Visited" },
                    { id: "wishlist", label: "Planned" },
                  ]}
                  active={filter}
                  onChange={setFilter}
                />
              </div>
              <div className="flex flex-col gap-1 max-h-[420px] overflow-y-auto">
                {filteredPlaces.map((p) => {
                  const visited = placeIsVisited(p);
                  const active = selected?.place_key === p.place_key;
                  return (
                    <button
                      key={p.place_key}
                      type="button"
                      onClick={() => {
                        setSelectedKey(p.place_key);
                        if (view === "globe") setRotation([-p.longitude, -p.latitude, 0]);
                      }}
                      className={`flex items-center justify-between gap-2 px-3 py-2 rounded-[8px] text-left cursor-pointer border ${
                        active
                          ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                          : "border-transparent hover:border-line-1"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-ink-1">
                          {flagEmoji(p.country_code)} {p.label}
                        </div>
                        <div className="text-[12px] text-ink-3">
                          {p.country_name || p.country_code || ""} · {statusLabel(p)}
                        </div>
                      </div>
                      <Marker dim={visited ? "blue" : "warn"} filled />
                    </button>
                  );
                })}
              </div>
            </Panel>

            <Panel>
              {selected ? (
                <>
                  <PanelHeader
                    title={`${flagEmoji(selected.country_code)} ${selected.label}`}
                    meta={[selected.region, selected.country_name].filter(Boolean).join(", ")}
                    actions={
                      <Pill dim={placeIsVisited(selected) ? "ok" : "warn"}>
                        {statusLabel(selected)}
                      </Pill>
                    }
                  />
                  <div className="mono text-[12px] text-ink-3 mb-3">
                    {selected.latitude.toFixed(4)}, {selected.longitude.toFixed(4)}
                    {selected.first_seen_date ? ` · First: ${selected.first_seen_date}` : ""}
                    {selected.last_seen_date && selected.last_seen_date !== selected.first_seen_date
                      ? ` · Last: ${selected.last_seen_date}`
                      : ""}
                  </div>
                  {selected.notes && (
                    <p className="text-[14px] text-ink-1 leading-relaxed mb-4 whitespace-pre-wrap">
                      {selected.notes}
                    </p>
                  )}
                  <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3 mb-2">
                    Visits ({selected.visits.length})
                  </div>
                  {selected.visits.length === 0 ? (
                    <p className="text-[13px] text-ink-3">No individual visits recorded for this place.</p>
                  ) : (
                    <div className="divide-y divide-line-1">
                      {selected.visits.map((v) => (
                        <div key={v.id} className="py-3 flex flex-col gap-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[14px] font-medium text-ink-1">{v.title}</span>
                            <span className="mono text-[12px] text-ink-3">
                              {v.arrival_date}
                              {v.departure_date && v.departure_date !== v.arrival_date
                                ? ` → ${v.departure_date}`
                                : ""}
                            </span>
                          </div>
                          {(v.purpose || v.training_focus) && (
                            <div className="flex flex-wrap gap-1.5">
                              {v.purpose && <Pill>{v.purpose}</Pill>}
                              {v.training_focus && <Pill dim="health">{v.training_focus}</Pill>}
                            </div>
                          )}
                          {v.notes && (
                            <p className="text-[13px] text-ink-2 leading-relaxed whitespace-pre-wrap">
                              {v.notes}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <EmptyState title="Select a place" hint="Choose a pin on the map or a place from the list." />
              )}
            </Panel>
          </div>
        </>
      )}
    </PageShell>
  );
}
