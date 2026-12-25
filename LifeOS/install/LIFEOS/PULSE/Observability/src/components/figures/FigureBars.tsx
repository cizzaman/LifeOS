"use client";

import type { CSSProperties } from "react";
import { TONE_VAR, useVizTipProps, type FigureTone, type VizTipData } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";

export interface FigureBarItem {
  label: string;
  value: number;
  tone?: FigureTone;
  tip?: VizTipData;
  ariaLabel?: string;
}

export interface FigureBarsProps {
  id?: string;
  items: FigureBarItem[];
  unit?: string;
  tone?: FigureTone;
  threshold?: { value: number; label?: string };
  caption?: string;
  ariaLabel: string;
  height?: number;
  formatValue?: (v: number) => string;
  className?: string;
}

/**
 * Computes a clean axis tick step yielding roughly 3 to 5 intervals for `max`.
 * Returns whole integers whenever `max >= 1`.
 */
export function niceStep(max: number, steps = 4): number {
  if (!Number.isFinite(max) || max <= 0) return 1;
  const target = Math.max(1, Math.min(6, Math.round(steps)));
  const rough = max / target;
  const exp = Math.floor(Math.log10(rough));
  const pow = Math.pow(10, exp);
  const norm = rough / pow;

  const nice = norm <= 1.2 ? 1 : norm <= 2.5 ? 2 : norm <= 5 ? 5 : 10;
  const step = nice * pow;

  if (max >= 1 && step < 1) return 1;
  return Number(step.toPrecision(10));
}

function defaultFormatValue(v: number): string {
  if (!Number.isFinite(v)) return "0";
  if (Math.abs(v) >= 1000 && Number.isInteger(v)) {
    return v.toLocaleString("nb-NO");
  }
  return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(1)));
}

interface BarColumnProps {
  index: number;
  item: FigureBarItem;
  toneColor: string;
  slotLeft: number;
  slotWidth: number;
  barWidth: number;
  barY: number;
  barHeight: number;
  plotTop: number;
  plotHeight: number;
  showLabel: boolean;
  labelY: number;
  formattedValue: string;
  unit?: string;
}

function BarColumn({
  index,
  item,
  toneColor,
  slotLeft,
  slotWidth,
  barWidth,
  barY,
  barHeight,
  plotTop,
  plotHeight,
  showLabel,
  labelY,
  formattedValue,
  unit,
}: BarColumnProps) {
  const tipProps = useVizTipProps(item.tip);
  const cx = slotLeft + slotWidth / 2;
  const x = cx - barWidth / 2;
  const label =
    item.ariaLabel ??
    `${item.label}: ${formattedValue}${unit ? ` ${unit}` : ""}`;

  return (
    <g
      className="doc-bar-group"
      style={
        {
          "--tone": toneColor,
          "--bar-index": index,
        } as CSSProperties
      }
    >
      {barHeight > 0 ? (
        <rect
          className="doc-bar-fill doc-grow-y"
          x={x}
          y={barY}
          width={barWidth}
          height={barHeight}
          rx={1}
        />
      ) : null}
      {showLabel ? (
        <text
          x={cx}
          y={labelY}
          textAnchor="middle"
          className="doc-axis-label"
        >
          {item.label}
        </text>
      ) : null}
      <rect
        className="doc-bar-hit"
        x={slotLeft}
        y={plotTop}
        width={slotWidth}
        height={plotHeight}
        fill="transparent"
        tabIndex={0}
        role="img"
        aria-label={label}
        {...tipProps}
      >
        <title>{label}</title>
      </rect>
    </g>
  );
}

const VIEWBOX_WIDTH = 960;

export function FigureBars({
  id,
  items,
  unit,
  tone = "1",
  threshold,
  caption,
  ariaLabel,
  height = 220,
  formatValue = defaultFormatValue,
  className,
}: FigureBarsProps) {
  if (items.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen datapunkter å vise.
        </div>
      </FigureFrame>
    );
  }

  const safeHeight = Math.max(140, Math.round(height));
  const sanitizedValues = items.map((item) =>
    Number.isFinite(item.value) ? Math.max(0, item.value) : 0
  );
  const thresholdVal =
    threshold && Number.isFinite(threshold.value)
      ? Math.max(0, threshold.value)
      : null;

  const rawMax = Math.max(
    0,
    ...sanitizedValues,
    thresholdVal ?? 0
  );
  const step = niceStep(rawMax > 0 ? rawMax : 1, 4);
  const yMax = Math.max(step, Math.ceil((rawMax > 0 ? rawMax : step) / step) * step);

  const ticks: number[] = [];
  for (let v = 0; v <= yMax + step * 0.001; v += step) {
    ticks.push(Number(v.toPrecision(10)));
  }

  const maxTickLen = Math.max(
    ...ticks.map((t) => formatValue(t).length),
    unit ? unit.length : 0
  );
  const marginLeft = Math.max(42, Math.min(88, maxTickLen * 8 + 14));
  const marginRight = 10;
  const marginTop = 18;
  const marginBottom = 28;

  const plotW = VIEWBOX_WIDTH - marginLeft - marginRight;
  const plotH = safeHeight - marginTop - marginBottom;
  const baselineY = marginTop + plotH;

  const yOf = (v: number) =>
    baselineY - (Math.max(0, Math.min(v, yMax)) / yMax) * plotH;

  const slot = plotW / items.length;
  const barW = Math.min(24, Math.max(4, slot * 0.62));
  const every = slot >= 40 ? 1 : slot >= 20 ? 2 : 3;

  const thresholdY = thresholdVal !== null ? yOf(thresholdVal) : null;
  const thresholdTagWidth = threshold?.label
    ? Math.max(44, threshold.label.length * 7.6 + 16)
    : 0;

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      <div className="doc-svg-wrap">
        <svg
          className="doc-bars-svg"
          viewBox={`0 0 ${VIEWBOX_WIDTH} ${safeHeight}`}
          role="img"
          aria-label={ariaLabel}
        >
          {/* Horizontal gridlines and zero axis */}
          <g className="doc-bars-grid" aria-hidden="true">
            {ticks.map((tick) => {
              const y = yOf(tick);
              const isZero = tick === 0;
              return (
                <g key={tick}>
                  <line
                    x1={marginLeft}
                    x2={VIEWBOX_WIDTH - marginRight}
                    y1={y}
                    y2={y}
                    className={isZero ? "doc-axis-line" : "doc-grid-line"}
                  />
                  <text
                    x={marginLeft - 8}
                    y={y + 4}
                    textAnchor="end"
                    className="doc-axis-label"
                  >
                    {formatValue(tick)}
                  </text>
                </g>
              );
            })}
            {unit ? (
              <text
                x={marginLeft - 8}
                y={12}
                textAnchor="end"
                className="doc-axis-unit"
              >
                {unit}
              </text>
            ) : null}
          </g>

          {/* Bars + hit targets */}
          <g className="doc-bars-series">
            {items.map((item, index) => {
              const val = sanitizedValues[index];
              const y = yOf(val);
              const barHeight = Math.max(0, baselineY - y);
              const barTone = TONE_VAR[item.tone ?? tone];
              const showLabel = index % every === 0;
              return (
                <BarColumn
                  key={`${item.label}-${index}`}
                  index={index}
                  item={item}
                  toneColor={barTone}
                  slotLeft={marginLeft + index * slot}
                  slotWidth={slot}
                  barWidth={barW}
                  barY={y}
                  barHeight={barHeight}
                  plotTop={marginTop}
                  plotHeight={plotH}
                  showLabel={showLabel}
                  labelY={safeHeight - 8}
                  formattedValue={formatValue(val)}
                  unit={unit}
                />
              );
            })}
          </g>

          {/* Optional threshold line */}
          {thresholdY !== null ? (
            <g className="doc-bars-threshold" aria-hidden="true">
              <line
                x1={marginLeft}
                x2={VIEWBOX_WIDTH - marginRight}
                y1={thresholdY}
                y2={thresholdY}
                className="doc-threshold-line"
              />
              {threshold?.label ? (
                <g>
                  <rect
                    x={VIEWBOX_WIDTH - marginRight - thresholdTagWidth - 4}
                    y={
                      thresholdY > marginTop + 26
                        ? thresholdY - 24
                        : thresholdY + 4
                    }
                    width={thresholdTagWidth}
                    height={20}
                    rx={4}
                    className="doc-tag-bg"
                  />
                  <text
                    x={VIEWBOX_WIDTH - marginRight - thresholdTagWidth / 2 - 4}
                    y={
                      thresholdY > marginTop + 26
                        ? thresholdY - 10
                        : thresholdY + 18
                    }
                    textAnchor="middle"
                    className="doc-threshold-label"
                  >
                    {threshold.label}
                  </text>
                </g>
              ) : null}
            </g>
          ) : null}
        </svg>
      </div>
    </FigureFrame>
  );
}
