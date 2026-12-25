"use client";

import { useEffect, useState } from "react";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  Pill,
  Marker,
  InfoTip,
  type Dim,
  type TechDetailSection,
} from "@/components/ui/chrome";

const AIR_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "US EPA AQI Scale (PM2.5)",
    body: "0–50 Good · 51–100 Moderate · 101–150 Unhealthy for Sensitive Groups · 151–200 Unhealthy · 201–300 Very Unhealthy · 301+ Hazardous.",
  },
  {
    heading: "CO₂ Ventilation Bands",
    body: "Under 800 ppm indicates fresh air; 800–1200 ppm is elevated; 1200–2000 ppm feels stuffy and reduces cognitive sharpness; above 2000 ppm signals poor ventilation.",
  },
  {
    heading: "TVOC & NOx Gas Indices",
    body: "Sensirion gas indices are relative scores centered at a 24-hour baseline (100 for TVOC, 1 for NOx). Sustained readings well above baseline flag airborne organics or combustion byproducts.",
  },
  {
    heading: "Polling & Cache",
    body: "Updated every 5 minutes by the Pulse AirGradient poller and re-read in the browser every 60 seconds.",
    mono: "GET /api/life/air\nbun ~/.claude/LIFEOS/PULSE/checks/airgradient-poll.ts",
  },
];

interface AirMonitor {
  id: number;
  name: string;
  pm25: number | null;
  co2: number | null;
  temp: number | null;
  rh: number | null;
  tvoc: number | null;
  nox: number | null;
  aqi: number | null;
  aqiLabel: string | null;
  timestamp: string;
  type: string | null;
}

interface AirData {
  fetched_at: string | null;
  count: number;
  worst_aqi: number | null;
  worst_label: string | null;
  monitors: AirMonitor[];
  error?: string;
}

// Air quality is status: each US EPA band maps to a 7px ok / warn / err key beside
// neutral text. The band name carries the finer grade.
function aqiDim(aqi: number | null): Dim {
  if (aqi === null) return "neutral";
  if (aqi <= 50) return "ok";
  if (aqi <= 150) return "warn";
  return "err";
}

function co2Dim(co2: number | null): Dim {
  if (co2 === null) return "neutral";
  if (co2 < 800) return "ok";
  if (co2 < 2000) return "warn";
  return "err";
}

function co2Label(co2: number | null): string {
  if (co2 === null) return "";
  if (co2 < 800) return "fresh";
  if (co2 < 1200) return "elevated";
  if (co2 < 2000) return "stuffy";
  return "poor";
}

function freshness(iso: string | null): string {
  if (!iso) return "unknown";
  const age = Date.now() - new Date(iso).getTime();
  const m = Math.round(age / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ago`;
}

function Banner({ air }: { air: AirData | null }) {
  const worstAqi = air?.worst_aqi ?? null;
  const worstLabel = air?.worst_label ?? null;
  const count = air?.count ?? 0;
  const fetched = freshness(air?.fetched_at ?? null);
  return (
    <Panel>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="label-caps">Air Quality</div>
        <div className="mono text-[12px] text-ink-3">cached {fetched}</div>
      </div>
      <p
        className="text-ink-1 mt-2"
        style={{ font: "500 var(--type-figure)/1.3 var(--font-display)", letterSpacing: "-0.01em" }}
      >
        Worst AQI across {count} monitor{count === 1 ? "" : "s"}:{" "}
        <span className="inline-flex items-baseline gap-2 whitespace-nowrap">
          <span className="self-center inline-flex"><Marker dim={aqiDim(worstAqi)} /></span>
          <span className="mono" style={{ fontWeight: 400 }}>{worstAqi ?? "—"}</span>
        </span>
        {worstLabel && (
          <span className="ml-2 text-ink-2" style={{ fontSize: "0.7em" }}>
            ({worstLabel})
          </span>
        )}
      </p>
      <p className="mt-2 text-sm text-ink-2">
        Updated automatically every 5 minutes from your connected air monitors.
      </p>
    </Panel>
  );
}

function Metric({
  label,
  value,
  unit,
  status,
  tip,
}: {
  label: string;
  value: string | null;
  unit?: string;
  status?: Dim;
  tip?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <Marker dim={status} />
        <span className="label-caps">{label}</span>
        {tip && <InfoTip size="sm" title={label} text={tip} />}
      </div>
      <div className="mono text-[20px] text-ink-1">
        {value ?? "—"}
        {value !== null && unit && (
          <span className="text-xs ml-1 text-ink-3">{unit}</span>
        )}
      </div>
    </div>
  );
}

function MonitorCard({ m }: { m: AirMonitor }) {
  const aqi = m.aqi;
  const co2 = m.co2;
  const co2Lbl = co2Label(co2);
  return (
    <Panel className="p-5">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h3 className="text-ink-1">{m.name}</h3>
        <div className="flex items-center gap-4 flex-wrap">
          {m.type && <Pill>{m.type}</Pill>}
          <Pill dim={aqiDim(aqi)}>
            AQI {aqi ?? "—"}
            {m.aqiLabel && ` · ${m.aqiLabel}`}
          </Pill>
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
        <Metric
          label="PM 2.5"
          value={m.pm25 !== null ? m.pm25.toFixed(1) : null}
          unit="µg/m³"
          status={aqiDim(aqi)}
          tip="Fine inhalable particles (≤ 2.5 µm) in µg/m³. Primary driver of US EPA AQI."
        />
        <Metric
          label="CO₂"
          value={co2 !== null ? String(co2) : null}
          unit={co2Lbl ? `ppm · ${co2Lbl}` : "ppm"}
          status={co2Dim(co2)}
          tip="Carbon dioxide concentration in ppm. Tracks indoor ventilation quality (< 800 ppm is fresh)."
        />
        <Metric
          label="Temp"
          value={m.temp !== null ? m.temp.toFixed(1) : null}
          unit="°C"
          tip="Ambient temperature measured at the sensor in degrees Celsius."
        />
        <Metric
          label="Humidity"
          value={m.rh !== null ? String(m.rh) : null}
          unit="%"
          tip="Relative humidity percentage. Comfortable indoor air is typically 40–60%."
        />
        <Metric
          label="TVOC"
          value={m.tvoc !== null ? String(m.tvoc) : null}
          unit="idx"
          tip="Total Volatile Organic Compounds index (100 = 24h baseline; higher means more airborne organics)."
        />
        <Metric
          label="NOx"
          value={m.nox !== null ? String(m.nox) : null}
          unit="idx"
          tip="Nitrogen Oxides index (1 = normal indoor baseline; rises near gas stoves or traffic exhaust)."
        />
      </div>
      <div className="mt-4 pt-3 flex items-center justify-between gap-2 flex-wrap mono text-[12px] text-ink-3 border-t border-line-1">
        <span>
          id {m.id}
          {m.type ? ` · ${m.type}` : ""}
        </span>
        <span>{freshness(m.timestamp)}</span>
      </div>
    </Panel>
  );
}

function Legend() {
  return (
    <Panel className="p-4">
      <PanelHeader title="US AQI (PM2.5) scale" />
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs">
        {([
          { dim: "ok", label: "0–50 Good" },
          { dim: "warn", label: "51–100 Moderate" },
          { dim: "warn", label: "101–150 USG" },
          { dim: "err", label: "151–200 Unhealthy" },
          { dim: "err", label: "201–300 Very Unhealthy" },
          { dim: "err", label: "300+ Hazardous" },
        ] as { dim: Dim; label: string }[]).map((band) => (
          <div key={band.label} className="flex items-center gap-2">
            <Marker dim={band.dim} />
            <span className="text-ink-2">{band.label}</span>
          </div>
        ))}
      </div>
      <div className="mt-3 pt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-ink-3 border-t border-line-1">
        <span className="inline-flex items-center gap-2"><Marker dim="ok" />CO₂ &lt; 800 fresh</span>
        <span className="inline-flex items-center gap-2"><Marker dim="warn" />800–1200 elevated</span>
        <span className="inline-flex items-center gap-2"><Marker dim="warn" />1200–2000 stuffy</span>
        <span className="inline-flex items-center gap-2"><Marker dim="err" />&gt; 2000 poor</span>
      </div>
    </Panel>
  );
}

export default function AirPage() {
  const [air, setAir] = useState<AirData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/life/air")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setAir)
      .catch((err) => setError(String(err)));
    const interval = setInterval(() => {
      fetch("/api/life/air")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setAir(d))
        .catch(() => {});
    }, 60_000);
    return () => clearInterval(interval);
  }, []);

  if (error) {
    return (
      <PageShell>
        <PageHeader
          title="Air"
          art="air"
          subtitle="Indoor and outdoor air quality across your home monitors."
          help="Live particulate matter (PM2.5), CO₂ ventilation, temperature, humidity, TVOC, and NOx readings."
          techEyebrow="Air Quality & Thresholds"
          techSections={AIR_TECH_SECTIONS}
        />
        <Panel>
          <div className="text-ink-1 text-sm flex items-center gap-2">
            <Marker dim="err" /> Air Quality unavailable: {error}
          </div>
        </Panel>
      </PageShell>
    );
  }

  const monitors = air?.monitors ?? [];
  const sorted = [...monitors].sort((a, b) => {
    const aOut = a.type === "outdoor" || a.name.toLowerCase().includes("backyard") ? 1 : 0;
    const bOut = b.type === "outdoor" || b.name.toLowerCase().includes("backyard") ? 1 : 0;
    return aOut - bOut || a.name.localeCompare(b.name);
  });

  return (
    <PageShell>
      <PageHeader
        title="Air"
        art="air"
        subtitle="Indoor and outdoor air quality across your home monitors."
        help="Live particulate matter (PM2.5), CO₂ ventilation, temperature, humidity, TVOC, and NOx readings across your AirGradient sensors."
        techEyebrow="Air Quality & Thresholds"
        techSections={AIR_TECH_SECTIONS}
      />
      <Banner air={air} />
      <Legend />
      {sorted.length === 0 ? (
        <>
          <EmptyStateGuide
            section="Air Quality"
            description="Indoor air monitoring data. Add an AirGradient (or compatible) device and wire its API key to populate."
            hideInterview
            daPromptExample="walk me through connecting an air quality sensor"
          />
          <Panel>
            <div className="p-4 text-center text-sm text-ink-2">
              No monitors in cache yet. Run{" "}
              <code className="mono text-ink-1 break-all">
                bun ~/.claude/LIFEOS/PULSE/checks/airgradient-poll.ts
              </code>{" "}
              to prime, or wait for the next 5-minute poll.
            </div>
          </Panel>
        </>
      ) : (
        <section className="flex flex-col gap-4">
          {sorted.map((m) => (
            <MonitorCard key={m.id} m={m} />
          ))}
        </section>
      )}
    </PageShell>
  );
}
