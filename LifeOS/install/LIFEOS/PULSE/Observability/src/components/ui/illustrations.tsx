"use client";

/**
 * Cohesive hairline SVG illustration & diagram library for LifeOS Pulse.
 * Uses CSS custom properties exclusively (zero hardcoded hex colors) so every
 * graphic renders natively across all 6 canonical themes.
 */

import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { InfoTip } from "./tooltip-modal";
export {
  ChartGlyph,
  type ChartGlyphKind,
  type ChartGlyphProps,
} from "@/components/viz/ChartGlyph";

export type PageArtKey =
  | "home"
  | "telos"
  | "life"
  | "work"
  | "projects"
  | "health"
  | "finances"
  | "business"
  | "growth"
  | "content"
  | "local"
  | "gear"
  | "books"
  | "cortex"
  | "synapse"
  | "atlas"
  | "pages"
  | "docs"
  | "memory"
  | "knowledge"
  | "system"
  | "skills"
  | "agents"
  | "security"
  | "usage"
  | "hooks"
  | "algorithm"
  | "upgrades"
  | "conduit"
  | "arbol"
  | "bunker"
  | "air"
  | "assets"
  | "assistant"
  | "hypotheses"
  | "ledger"
  | "performance"
  | "voice"
  | "services"
  | "xlikes"
  | "travel"
  | "anatomy"
  | "harness";

const STROKE = {
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  fill: "none",
};

function renderArtGlyph(art: PageArtKey): ReactNode {
  switch (art) {
    case "home":
      return (
        <>
          <rect x="10" y="10" width="9" height="9" rx="2" stroke="var(--ink)" {...STROKE} />
          <rect x="25" y="10" width="9" height="9" rx="2" stroke="var(--muted)" {...STROKE} />
          <rect x="10" y="25" width="9" height="9" rx="2" stroke="var(--muted)" {...STROKE} />
          <rect x="25" y="25" width="9" height="9" rx="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="22" cy="22" r="2.2" fill="var(--primary)" />
        </>
      );

    case "telos":
      return (
        <>
          <circle cx="22" cy="22" r="13" stroke="var(--border-strong)" {...STROKE} />
          <circle cx="22" cy="22" r="7.5" stroke="var(--ink)" {...STROKE} />
          <path d="M22 6V11M22 33V38M6 22H11M33 22H38" stroke="var(--muted)" {...STROKE} />
          <path d="M22 22L31 13" stroke="var(--primary)" {...STROKE} />
          <path d="M27 13H31V17" stroke="var(--primary)" {...STROKE} />
          <circle cx="22" cy="22" r="2.2" fill="var(--primary)" />
        </>
      );

    case "life":
      return (
        <>
          <circle cx="17.5" cy="17.5" r="7" stroke="var(--viz-1)" {...STROKE} />
          <circle cx="26.5" cy="17.5" r="7" stroke="var(--viz-2)" {...STROKE} />
          <circle cx="17.5" cy="26.5" r="7" stroke="var(--viz-3)" {...STROKE} />
          <circle cx="26.5" cy="26.5" r="7" stroke="var(--viz-4)" {...STROKE} />
          <circle cx="22" cy="22" r="2.2" fill="var(--primary)" />
        </>
      );

    case "work":
      return (
        <>
          <rect x="9" y="10" width="7" height="24" rx="2" stroke="var(--muted)" {...STROKE} />
          <rect x="18.5" y="10" width="7" height="18" rx="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <rect x="28" y="10" width="7" height="24" rx="2" stroke="var(--ink)" {...STROKE} />
          <line x1="11" y1="15" x2="14" y2="15" stroke="var(--muted)" {...STROKE} />
          <line x1="20.5" y1="15" x2="23.5" y2="15" stroke="var(--primary)" {...STROKE} />
          <line x1="30" y1="15" x2="33" y2="15" stroke="var(--ink)" {...STROKE} />
          <line x1="30" y1="20" x2="33" y2="20" stroke="var(--ink)" {...STROKE} />
        </>
      );

    case "projects":
      return (
        <>
          <rect x="9" y="10" width="26" height="24" rx="2.5" stroke="var(--ink)" {...STROKE} />
          <path d="M9 17H35M18 17V34M27 17V34" stroke="var(--border-strong)" {...STROKE} />
          <rect x="18" y="17" width="9" height="9" fill="var(--primary-soft)" stroke="var(--primary)" strokeWidth={1.5} />
          <circle cx="13" cy="13.5" r="1.2" fill="var(--primary)" />
        </>
      );

    case "health":
      return (
        <>
          <circle cx="22" cy="22" r="13.5" stroke="var(--border-strong)" {...STROKE} />
          <path
            d="M8.5 22H14.5L17.5 14.5L21.5 29L25.5 18L28 22H35.5"
            stroke="var(--primary)"
            {...STROKE}
          />
          <circle cx="25.5" cy="18" r="1.8" fill="var(--ok)" />
        </>
      );

    case "finances":
      return (
        <>
          <path d="M9 32H35" stroke="var(--ink)" {...STROKE} />
          <rect x="11" y="23" width="5" height="9" rx="1" stroke="var(--muted)" {...STROKE} />
          <rect x="19.5" y="17" width="5" height="15" rx="1" stroke="var(--ink)" {...STROKE} />
          <rect x="28" y="11" width="5" height="21" rx="1" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <path d="M11 16L20 12L31 8.5" stroke="var(--primary)" {...STROKE} />
        </>
      );

    case "business":
      return (
        <>
          <circle cx="17" cy="24" r="6.5" stroke="var(--ink)" {...STROKE} />
          <circle cx="17" cy="24" r="2" fill="var(--ink)" />
          <circle cx="28" cy="16" r="5" stroke="var(--primary)" {...STROKE} />
          <circle cx="28" cy="16" r="1.8" fill="var(--primary)" />
          <path d="M17 15V17.5M17 30.5V33M8 24H10.5M23.5 24H26" stroke="var(--muted)" {...STROKE} />
          <path d="M28 9V11M28 21V23M33 16H35" stroke="var(--primary)" {...STROKE} />
        </>
      );

    case "growth":
      return (
        <>
          <path d="M10 33V11M10 33H34" stroke="var(--border-strong)" {...STROKE} />
          <path d="M12 29L18 24L23 26L32 13" stroke="var(--primary)" {...STROKE} />
          <path d="M27.5 13H32V17.5" stroke="var(--primary)" {...STROKE} />
          <circle cx="18" cy="24" r="1.6" fill="var(--ink)" />
          <circle cx="23" cy="26" r="1.6" fill="var(--ink)" />
          <circle cx="32" cy="13" r="2" fill="var(--primary)" />
        </>
      );

    case "content":
      return (
        <>
          <rect x="8.5" y="13" width="27" height="18" rx="2.5" stroke="var(--ink)" {...STROKE} />
          <line x1="15" y1="13" x2="15" y2="31" stroke="var(--border-strong)" {...STROKE} />
          <line x1="29" y1="13" x2="29" y2="31" stroke="var(--border-strong)" {...STROKE} />
          <path d="M20 18.5L26 22L20 25.5Z" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} strokeLinejoin="round" />
          <line x1="11" y1="17" x2="12.5" y2="17" stroke="var(--muted)" {...STROKE} />
          <line x1="11" y1="27" x2="12.5" y2="27" stroke="var(--muted)" {...STROKE} />
          <line x1="31.5" y1="17" x2="33" y2="17" stroke="var(--muted)" {...STROKE} />
          <line x1="31.5" y1="27" x2="33" y2="27" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "local":
      return (
        <>
          <path d="M9 32L14 25H30L35 32H9Z" stroke="var(--border-strong)" {...STROKE} />
          <path
            d="M22 9C17.6 9 14 12.5 14 16.8C14 22.4 22 29.5 22 29.5C22 29.5 30 22.4 30 16.8C30 12.5 26.4 9 22 9Z"
            stroke="var(--ink)"
            {...STROKE}
          />
          <circle cx="22" cy="16.8" r="2.8" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
        </>
      );

    case "gear":
      return (
        <>
          <circle cx="22" cy="22" r="11" stroke="var(--border-strong)" strokeDasharray="3 3" {...STROKE} />
          <circle cx="22" cy="22" r="6" stroke="var(--ink)" {...STROKE} />
          <path d="M22 9V14M22 30V35M9 22H14M30 22H35" stroke="var(--primary)" {...STROKE} />
          <circle cx="22" cy="22" r="2" fill="var(--primary)" />
        </>
      );

    case "books":
      return (
        <>
          <path d="M22 14C19 12 14 11.5 10 12.5V31C14 30 19 30.5 22 32.5" stroke="var(--ink)" {...STROKE} />
          <path d="M22 14C25 12 30 11.5 34 12.5V31C30 30 25 30.5 22 32.5" stroke="var(--ink)" {...STROKE} />
          <line x1="22" y1="14" x2="22" y2="32.5" stroke="var(--primary)" {...STROKE} />
          <line x1="13.5" y1="17.5" x2="18.5" y2="18" stroke="var(--muted)" {...STROKE} />
          <line x1="13.5" y1="22.5" x2="18.5" y2="23" stroke="var(--muted)" {...STROKE} />
          <line x1="25.5" y1="18" x2="30.5" y2="17.5" stroke="var(--primary)" {...STROKE} />
          <line x1="25.5" y1="23" x2="30.5" y2="22.5" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "cortex":
      return (
        <>
          <path d="M13 15L22 10L31 15V29L22 34L13 29Z" stroke="var(--border-strong)" {...STROKE} />
          <path d="M13 15L22 22L31 15M22 22V34M13 29L22 22L31 29" stroke="var(--ink)" {...STROKE} />
          <circle cx="22" cy="22" r="3" fill="var(--primary-soft)" stroke="var(--primary)" strokeWidth={1.5} />
          <circle cx="22" cy="10" r="1.7" fill="var(--primary)" />
          <circle cx="13" cy="15" r="1.5" fill="var(--muted)" />
          <circle cx="31" cy="15" r="1.5" fill="var(--muted)" />
        </>
      );

    case "synapse":
      return (
        <>
          <path d="M10 12L21 20M10 22H20M10 32L21 24" stroke="var(--muted)" {...STROKE} />
          <circle cx="10" cy="12" r="1.8" fill="var(--ink)" />
          <circle cx="10" cy="22" r="1.8" fill="var(--ink)" />
          <circle cx="10" cy="32" r="1.8" fill="var(--ink)" />
          <polygon
            points="28,13 35,22 28,31 21,22"
            stroke="var(--primary)"
            fill="var(--primary-soft)"
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
          <circle cx="28" cy="22" r="2" fill="var(--primary)" />
        </>
      );

    case "atlas":
      return (
        <>
          <circle cx="22" cy="22" r="12.5" stroke="var(--ink)" {...STROKE} />
          <ellipse cx="22" cy="22" rx="5.5" ry="12.5" stroke="var(--border-strong)" {...STROKE} />
          <line x1="9.5" y1="22" x2="34.5" y2="22" stroke="var(--border-strong)" {...STROKE} />
          <path d="M15 16L22 22L29 17" stroke="var(--primary)" {...STROKE} />
          <circle cx="15" cy="16" r="1.8" fill="var(--primary)" />
          <circle cx="29" cy="17" r="1.8" fill="var(--primary)" />
        </>
      );

    case "pages":
      return (
        <>
          <rect x="11" y="13" width="18" height="22" rx="2" stroke="var(--border-strong)" {...STROKE} />
          <path d="M15 9H28L33 14V31H15V9Z" stroke="var(--ink)" fill="var(--surface)" strokeWidth={1.5} strokeLinejoin="round" />
          <path d="M28 9V14H33" stroke="var(--primary)" {...STROKE} />
          <line x1="19" y1="19" x2="29" y2="19" stroke="var(--primary)" {...STROKE} />
          <line x1="19" y1="24" x2="27" y2="24" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "docs":
      return (
        <>
          <rect x="11" y="9" width="22" height="26" rx="2.5" stroke="var(--ink)" {...STROKE} />
          <line x1="16.5" y1="9" x2="16.5" y2="35" stroke="var(--border-strong)" {...STROKE} />
          <line x1="20" y1="15" x2="29" y2="15" stroke="var(--primary)" {...STROKE} />
          <line x1="20" y1="20" x2="29" y2="20" stroke="var(--muted)" {...STROKE} />
          <line x1="20" y1="25" x2="26" y2="25" stroke="var(--muted)" {...STROKE} />
          <circle cx="13.8" cy="15" r="1.1" fill="var(--primary)" />
        </>
      );

    case "memory":
      return (
        <>
          <rect x="10" y="11" width="24" height="7.5" rx="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <rect x="10" y="21" width="24" height="6" rx="2" stroke="var(--ink)" {...STROKE} />
          <rect x="10" y="29.5" width="24" height="5" rx="2" stroke="var(--muted)" {...STROKE} />
          <circle cx="14.5" cy="14.8" r="1.3" fill="var(--primary)" />
          <line x1="19" y1="14.8" x2="29" y2="14.8" stroke="var(--primary)" {...STROKE} />
        </>
      );

    case "knowledge":
      return (
        <>
          <path d="M22 10L32 16L29 29L15 29L12 16Z" stroke="var(--border-strong)" {...STROKE} />
          <path d="M22 10V22M32 16L22 22M12 16L22 22M22 22L29 29M22 22L15 29" stroke="var(--ink)" {...STROKE} />
          <circle cx="22" cy="22" r="2.6" fill="var(--primary)" />
          <circle cx="22" cy="10" r="1.8" fill="var(--ink)" />
          <circle cx="32" cy="16" r="1.8" fill="var(--ink)" />
          <circle cx="12" cy="16" r="1.8" fill="var(--ink)" />
        </>
      );

    case "system":
      return (
        <>
          <rect x="10" y="10" width="24" height="6.5" rx="2" stroke="var(--ink)" {...STROKE} />
          <rect x="10" y="19" width="24" height="6.5" rx="2" stroke="var(--ink)" {...STROKE} />
          <rect x="10" y="28" width="24" height="6.5" rx="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <circle cx="14" cy="13.25" r="1.3" fill="var(--ok)" />
          <circle cx="14" cy="22.25" r="1.3" fill="var(--ok)" />
          <circle cx="14" cy="31.25" r="1.3" fill="var(--primary)" />
          <line x1="25" y1="13.25" x2="30" y2="13.25" stroke="var(--muted)" {...STROKE} />
          <line x1="25" y1="22.25" x2="30" y2="22.25" stroke="var(--muted)" {...STROKE} />
          <line x1="25" y1="31.25" x2="30" y2="31.25" stroke="var(--primary)" {...STROKE} />
        </>
      );

    case "skills":
      return (
        <>
          <rect x="10" y="10" width="10.5" height="10.5" rx="2" stroke="var(--ink)" {...STROKE} />
          <rect x="23.5" y="10" width="10.5" height="10.5" rx="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <rect x="10" y="23.5" width="10.5" height="10.5" rx="2" stroke="var(--muted)" {...STROKE} />
          <path d="M23.5 28.75H34M28.75 23.5V34" stroke="var(--ink)" {...STROKE} />
        </>
      );

    case "agents":
      return (
        <>
          <path d="M22 12L12 30H32Z" stroke="var(--border-strong)" {...STROKE} />
          <path d="M22 12V24M12 30L22 24L32 30" stroke="var(--primary)" {...STROKE} />
          <circle cx="22" cy="12" r="3" fill="var(--surface)" stroke="var(--primary)" strokeWidth={1.5} />
          <circle cx="12" cy="30" r="3" fill="var(--surface)" stroke="var(--ink)" strokeWidth={1.5} />
          <circle cx="32" cy="30" r="3" fill="var(--surface)" stroke="var(--ink)" strokeWidth={1.5} />
          <circle cx="22" cy="24" r="2" fill="var(--primary)" />
        </>
      );

    case "security":
      return (
        <>
          <path
            d="M22 8.5L33.5 13V21.5C33.5 28.5 28.6 33.2 22 35.8C15.4 33.2 10.5 28.5 10.5 21.5V13L22 8.5Z"
            stroke="var(--ink)"
            {...STROKE}
          />
          <path
            d="M22 13L29 15.8V21.2C29 25.8 26 29 22 30.8C18 29 15 25.8 15 21.2V15.8L22 13Z"
            stroke="var(--primary)"
            fill="var(--primary-soft)"
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
          <circle cx="22" cy="21.5" r="2.2" fill="var(--primary)" />
        </>
      );

    case "usage":
      return (
        <>
          <path d="M11 28A12.5 12.5 0 1 1 33 28" stroke="var(--border-strong)" {...STROKE} />
          <path d="M11 28A12.5 12.5 0 0 1 28.5 11.5" stroke="var(--primary)" {...STROKE} />
          <path d="M22 24L29 16" stroke="var(--ink)" {...STROKE} />
          <circle cx="22" cy="24" r="2.4" fill="var(--primary)" />
        </>
      );

    case "hooks":
      return (
        <>
          <path d="M10 14C16 14 18 22 22 22C26 22 28 30 34 30" stroke="var(--ink)" {...STROKE} />
          <path d="M22 10V34" stroke="var(--border-strong)" strokeDasharray="2.5 2.5" {...STROKE} />
          <rect x="18.5" y="18.5" width="7" height="7" rx="1.5" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <circle cx="10" cy="14" r="2" fill="var(--muted)" />
          <circle cx="34" cy="30" r="2" fill="var(--primary)" />
        </>
      );

    case "algorithm":
      return (
        <>
          <polygon
            points="22,9 33,22 22,35 11,22"
            stroke="var(--ink)"
            {...STROKE}
          />
          <polygon
            points="22,15 27.5,22 22,29 16.5,22"
            stroke="var(--primary)"
            fill="var(--primary-soft)"
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
          <circle cx="22" cy="22" r="2" fill="var(--primary)" />
        </>
      );

    case "upgrades":
      return (
        <>
          <path d="M13 31L22 23L31 31" stroke="var(--muted)" {...STROKE} />
          <path d="M13 24L22 16L31 24" stroke="var(--ink)" {...STROKE} />
          <path d="M13 17L22 9L31 17" stroke="var(--primary)" {...STROKE} />
        </>
      );

    case "conduit":
      return (
        <>
          <rect x="8.5" y="14" width="6.5" height="16" rx="2" stroke="var(--ink)" {...STROKE} />
          <rect x="29" y="14" width="6.5" height="16" rx="2" stroke="var(--ink)" {...STROKE} />
          <path d="M15 18.5H29M25.5 15.5L29 18.5L25.5 21.5" stroke="var(--primary)" {...STROKE} />
          <path d="M29 25.5H15M18.5 22.5L15 25.5L18.5 28.5" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "arbol":
      return (
        <>
          <path d="M22 11V21M22 21L13 30M22 21L22 31M22 21L31 30" stroke="var(--ink)" {...STROKE} />
          <circle cx="22" cy="11" r="2.8" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <circle cx="13" cy="31" r="2.2" fill="var(--primary)" />
          <circle cx="22" cy="32" r="2.2" fill="var(--ink)" />
          <circle cx="31" cy="31" r="2.2" fill="var(--muted)" />
        </>
      );

    case "bunker":
      return (
        <>
          <polygon
            points="22,8.5 34,15 34,29 22,35.5 10,29 10,15"
            stroke="var(--ink)"
            {...STROKE}
          />
          <rect x="16.5" y="19.5" width="11" height="9" rx="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <path d="M19 19.5V17A3 3 0 0 1 25 17V19.5" stroke="var(--primary)" {...STROKE} />
        </>
      );

    case "air":
      return (
        <>
          <path d="M9 16C13 13 18 13 22 16C26 19 31 19 35 16" stroke="var(--primary)" {...STROKE} />
          <path d="M9 22C13 19 18 19 22 22C26 25 31 25 35 22" stroke="var(--ink)" {...STROKE} />
          <path d="M9 28C13 25 18 25 22 28C26 31 31 31 35 28" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "assets":
      return (
        <>
          <polygon points="22,9 33,15.5 22,22 11,15.5" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} strokeLinejoin="round" />
          <path d="M11 15.5V28.5L22 35L33 28.5V15.5" stroke="var(--ink)" {...STROKE} />
          <line x1="22" y1="22" x2="22" y2="35" stroke="var(--ink)" {...STROKE} />
        </>
      );

    case "assistant":
      return (
        <>
          <ellipse cx="22" cy="22" rx="13.5" ry="6" transform="rotate(-24 22 22)" stroke="var(--border-strong)" {...STROKE} />
          <path
            d="M22 11.5L24.5 19.5L32.5 22L24.5 24.5L22 32.5L19.5 24.5L11.5 22L19.5 19.5Z"
            stroke="var(--primary)"
            fill="var(--primary-soft)"
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
        </>
      );

    case "voice":
      return (
        <>
          <rect
            x="17.5"
            y="9.5"
            width="9"
            height="14.5"
            rx="4.5"
            stroke="var(--primary)"
            fill="var(--primary-soft)"
            strokeWidth={1.5}
          />
          <path d="M13 21.5A9 9 0 0 0 31 21.5" stroke="var(--ink)" {...STROKE} />
          <path d="M22 30.5V35M17.5 35H26.5" stroke="var(--ink)" {...STROKE} />
          <path d="M9.5 16.5V22.5M34.5 16.5V22.5" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "hypotheses":
      return (
        <>
          <polygon points="22,10 34,32 10,32" stroke="var(--ink)" {...STROKE} />
          <path d="M17 24H27" stroke="var(--primary)" {...STROKE} />
          <circle cx="22" cy="18.5" r="2" fill="var(--primary)" />
          <line x1="22" y1="24" x2="22" y2="32" stroke="var(--border-strong)" {...STROKE} />
        </>
      );

    case "ledger":
      return (
        <>
          <line x1="15" y1="10" x2="15" y2="34" stroke="var(--border-strong)" {...STROKE} />
          <circle cx="15" cy="13" r="2.2" fill="var(--primary)" />
          <circle cx="15" cy="22" r="2.2" fill="var(--ink)" />
          <circle cx="15" cy="31" r="2.2" fill="var(--muted)" />
          <line x1="21" y1="13" x2="33" y2="13" stroke="var(--primary)" {...STROKE} />
          <line x1="21" y1="22" x2="31" y2="22" stroke="var(--ink)" {...STROKE} />
          <line x1="21" y1="31" x2="28" y2="31" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "performance":
      return (
        <>
          <rect x="9" y="11" width="26" height="22" rx="2.5" stroke="var(--ink)" {...STROKE} />
          <path d="M12 24L16.5 24L19.5 16L23.5 28L26.5 20L29 24H32" stroke="var(--primary)" {...STROKE} />
          <line x1="12" y1="15" x2="15" y2="15" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "services":
      return (
        <>
          <path d="M10 22V11H21L33 23L22 34L10 22Z" stroke="var(--ink)" {...STROKE} />
          <circle cx="16.5" cy="17.5" r="2" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <line x1="21" y1="25" x2="26" y2="20" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "xlikes":
      return (
        <>
          <path
            d="M22 33C22 33 11 26.2 11 18.4C11 14.8 13.7 12.2 17 12.2C19.2 12.2 21 13.4 22 15.1C23 13.4 24.8 12.2 27 12.2C30.3 12.2 33 14.8 33 18.4C33 26.2 22 33 22 33Z"
            stroke="var(--primary)"
            fill="var(--primary-soft)"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "travel":
      return (
        <>
          <circle cx="22" cy="22" r="12" stroke="var(--ink)" {...STROKE} />
          <ellipse cx="22" cy="22" rx="5.5" ry="12" stroke="var(--muted)" {...STROKE} />
          <line x1="10" y1="22" x2="34" y2="22" stroke="var(--muted)" {...STROKE} />
          <circle cx="26.5" cy="17.5" r="2.2" fill="var(--primary)" />
        </>
      );

    case "anatomy":
      return (
        <>
          <circle cx="22" cy="12" r="2.6" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <line x1="22" y1="15" x2="22" y2="26" stroke="var(--ink)" {...STROKE} />
          <line x1="13" y1="19" x2="31" y2="19" stroke="var(--ink)" {...STROKE} />
          <line x1="22" y1="26" x2="16" y2="34" stroke="var(--muted)" {...STROKE} />
          <line x1="22" y1="26" x2="28" y2="34" stroke="var(--muted)" {...STROKE} />
        </>
      );

    case "harness":
      return (
        <>
          <circle cx="22" cy="22" r="4.5" stroke="var(--primary)" fill="var(--primary-soft)" strokeWidth={1.5} />
          <path d="M22 9V17.5M22 26.5V35M9 22H17.5M26.5 22H35" stroke="var(--ink)" {...STROKE} />
          <circle cx="22" cy="9" r="2" fill="var(--primary)" />
          <circle cx="35" cy="22" r="2" fill="var(--ink)" />
          <circle cx="22" cy="35" r="2" fill="var(--muted)" />
          <circle cx="9" cy="22" r="2" fill="var(--ink)" />
        </>
      );
  }
}

/* ── PageEmblem ── */

export function PageEmblem({
  art,
  size = 44,
  className,
}: {
  art: PageArtKey;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 44 44"
      fill="none"
      aria-hidden="true"
      className={cn("shrink-0 select-none", className)}
    >
      <rect
        x="1"
        y="1"
        width="42"
        height="42"
        rx="10"
        fill="var(--surface-subtle)"
        stroke="var(--border-strong)"
        strokeWidth="1"
      />
      {renderArtGlyph(art)}
    </svg>
  );
}

/* ── PipelineDiagram ── */

export interface PipelineStage {
  id: string;
  label: string;
  count?: number;
  status?: "ok" | "warn" | "err" | "active" | "idle";
  tip?: string;
}

function stageStatusColor(status: PipelineStage["status"]): string {
  switch (status) {
    case "ok":
      return "var(--ok)";
    case "warn":
      return "var(--warn)";
    case "err":
      return "var(--err)";
    case "active":
      return "var(--primary)";
    default:
      return "var(--muted-2)";
  }
}

export function PipelineDiagram({
  stages,
  className,
}: {
  stages: PipelineStage[];
  className?: string;
}) {
  if (!stages.length) return null;

  return (
    <div
      role="list"
      aria-label="Pipeline stages"
      className={cn("flex flex-wrap items-center gap-y-2.5", className)}
    >
      {stages.map((stage, idx) => {
        const isActive = stage.status === "active";
        const color = stageStatusColor(stage.status);
        return (
          <div key={stage.id} role="listitem" className="inline-flex items-center">
            <div
              className={cn(
                "inline-flex items-center gap-2 px-3 py-2 rounded-[10px] border mono text-[12px]",
                isActive
                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                  : "border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2"
              )}
            >
              <span
                className="fig-key"
                style={{
                  color,
                  ...(isActive ? { background: color } : {}),
                }}
                aria-hidden
              />
              <span className="uppercase tracking-[0.06em] text-ink-1">{stage.label}</span>
              {stage.count !== undefined && (
                <span className="tabular-nums text-ink-3 pl-1 border-l border-line-1">
                  {stage.count}
                </span>
              )}
              {stage.tip && (
                <InfoTip
                  size="sm"
                  title={stage.label}
                  text={stage.tip}
                  label={`About ${stage.label}`}
                />
              )}
            </div>

            {idx < stages.length - 1 && (
              <svg
                width="24"
                height="14"
                viewBox="0 0 24 14"
                fill="none"
                aria-hidden="true"
                className="shrink-0 mx-0.5"
              >
                <line
                  x1="2"
                  y1="7"
                  x2="19"
                  y2="7"
                  stroke={isActive ? "var(--primary)" : "var(--border-strong)"}
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <path
                  d="M15.5 3.5L19.5 7L15.5 10.5"
                  stroke={isActive ? "var(--primary)" : "var(--border-strong)"}
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ── DefenseLayersDiagram ── */

export interface DefenseLayer {
  num: string;
  title: string;
  summary: string;
  tech: string;
  status?: "ok" | "warn" | "err";
}

function layerStatusColor(status?: DefenseLayer["status"]): string {
  if (status === "ok") return "var(--ok)";
  if (status === "warn") return "var(--warn)";
  if (status === "err") return "var(--err)";
  return "var(--primary)";
}

export function DefenseLayersDiagram({
  layers,
  onInspect,
  className,
}: {
  layers: DefenseLayer[];
  onInspect?: (idx: number) => void;
  className?: string;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const layerColor = (idx: number) => layerStatusColor(layers[idx]?.status);

  return (
    <div
      className={cn(
        "grid grid-cols-1 lg:grid-cols-[200px_minmax(0,1fr)] gap-5 items-center",
        className
      )}
    >
      {/* Concentric 3-layer shield schematic */}
      <div className="flex items-center justify-center p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]">
        <svg
          width="172"
          height="182"
          viewBox="0 0 172 182"
          fill="none"
          role="img"
          aria-label="Concentric defense layers"
          className="select-none"
        >
          {/* Outer Layer 0 */}
          <path
            d="M86 10L156 36V88C156 129 127 157 86 172C45 157 16 129 16 88V36L86 10Z"
            fill={hoveredIdx === 0 ? "var(--primary-soft)" : "var(--surface)"}
            stroke={hoveredIdx === 0 ? "var(--primary)" : layerColor(0)}
            strokeWidth={hoveredIdx === 0 ? 2 : 1.5}
            strokeLinejoin="round"
            className={onInspect ? "cursor-pointer" : undefined}
            onMouseEnter={() => setHoveredIdx(0)}
            onMouseLeave={() => setHoveredIdx(null)}
            onClick={() => onInspect?.(0)}
          />
          <text
            x="86"
            y="30"
            textAnchor="middle"
            fill="var(--muted)"
            style={{ fontFamily: "var(--font-mono)", fontSize: "12px", letterSpacing: "0.08em" }}
          >
            {layers[0]?.num ?? "L1"}
          </text>

          {/* Middle Layer 1 */}
          <path
            d="M86 38L134 56V91C134 119 114 138 86 149C58 138 38 119 38 91V56L86 38Z"
            fill={hoveredIdx === 1 ? "var(--primary-soft)" : "var(--surface-subtle)"}
            stroke={hoveredIdx === 1 ? "var(--primary)" : layerColor(1)}
            strokeWidth={hoveredIdx === 1 ? 2 : 1.5}
            strokeLinejoin="round"
            className={onInspect ? "cursor-pointer" : undefined}
            onMouseEnter={() => setHoveredIdx(1)}
            onMouseLeave={() => setHoveredIdx(null)}
            onClick={() => onInspect?.(1)}
          />
          <text
            x="86"
            y="57"
            textAnchor="middle"
            fill="var(--muted)"
            style={{ fontFamily: "var(--font-mono)", fontSize: "12px", letterSpacing: "0.08em" }}
          >
            {layers[1]?.num ?? "L2"}
          </text>

          {/* Inner Core Layer 2 */}
          <path
            d="M86 67L112 77V96C112 111 101 122 86 128C71 122 60 111 60 96V77L86 67Z"
            fill={hoveredIdx === 2 ? "var(--primary-soft)" : "var(--surface)"}
            stroke={hoveredIdx === 2 ? "var(--primary)" : layerColor(2)}
            strokeWidth={hoveredIdx === 2 ? 2 : 1.5}
            strokeLinejoin="round"
            className={onInspect ? "cursor-pointer" : undefined}
            onMouseEnter={() => setHoveredIdx(2)}
            onMouseLeave={() => setHoveredIdx(null)}
            onClick={() => onInspect?.(2)}
          />
          <text
            x="86"
            y="100"
            textAnchor="middle"
            fill="var(--ink)"
            style={{ fontFamily: "var(--font-mono)", fontSize: "12px", letterSpacing: "0.08em" }}
          >
            {layers[2]?.num ?? "L3"}
          </text>
        </svg>
      </div>

      {/* Interactive layer cards */}
      <div className="flex flex-col gap-2.5 min-w-0">
        {layers.map((layer, idx) => {
          const active = hoveredIdx === idx;
          const color = layerStatusColor(layer.status);
          return (
            <div
              key={`${layer.num}-${idx}`}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
              onClick={onInspect ? () => onInspect(idx) : undefined}
              role={onInspect ? "button" : undefined}
              tabIndex={onInspect ? 0 : undefined}
              onKeyDown={
                onInspect
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onInspect(idx);
                      }
                    }
                  : undefined
              }
              className={cn(
                "rounded-[10px] border p-3.5 transition-colors",
                active
                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                  : "border-[color:var(--border)] bg-[color:var(--surface)]",
                onInspect && "cursor-pointer"
              )}
              style={{ borderLeftColor: color, borderLeftWidth: 2 }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="fig-key" style={{ color }} aria-hidden />
                  <span className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                    {layer.num}
                  </span>
                  <span className="panel-title text-ink-1">{layer.title}</span>
                </div>
                <InfoTip
                  size="sm"
                  title={`${layer.num} · ${layer.title}`}
                  text={layer.tech}
                  label={`Technical details for ${layer.title}`}
                />
              </div>
              <p className="mt-1.5 text-[13px] text-ink-2 leading-relaxed">{layer.summary}</p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
