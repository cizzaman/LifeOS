/** Server-safe half of the theme and shell preferences module: storage keys and pre-paint script for layout.tsx. */

export const THEME_KEY = "shell-theme";
export const LEGACY_THEME_KEY = "pulse-theme";
export const LIGHT_THEME_KEY = "shell-light-theme";
export const MOTION_KEY = "shell-motion";
export const SIDEBAR_COLLAPSED_KEY = "shell-sidebar-collapsed";
export const DEFAULT_THEME = "light-green";

/**
 * Adressen avgjør visningen: den nye har sin egen port hos Tailscale Serve, og den gamle er styrende på alle andre.
 * Begge er samme tjener og samme data. Porten er også godtatt i lib/host-guard.ts.
 */
export const NY_PORT = "31338";
export const GAMMEL_PORT = "31337";

/** Valget i «Innstillinger». Nøkkelen er den Studio.valg("pulse", …) lagrer under, så panelet og siden leser det samme. */
export const FARGER_KEY = "studio_pulse_farger";

export const VALID_THEMES = [
  "light-green",
  "dark",
  "light",
  "light-pink",
  "paper",
  "paper-light",
] as const;

/** De seks temaene fra før. */
export type PulseTheme = (typeof VALID_THEMES)[number];
/** Et utseende fra settet i public/studio, for eksempel «terminal-mork». Settet eier listen, så navnet er fritt her. */
export type StudioTheme = `${string}-mork` | `${string}-lys`;
export type Theme = PulseTheme | StudioTheme;
export type MotionPref = "on" | "off";

/** Canonical --bg ground hex for each of the 6 themes (single source for pre-paint FOUC and theme-color meta). */
export const THEME_BG: Record<PulseTheme, string> = {
  "light-green": "#f0f5ec",
  dark: "#111111",
  light: "#fff7ed",
  "light-pink": "#fcf2f5",
  paper: "#191919",
  "paper-light": "#ffffff",
};

/** Tab and home-screen icons ship as pulse-icon-<dark|light>.* / pulse-touch-<dark|light>.png. */
export const ICON_SWAP = `function(k){document.querySelectorAll('link[rel~="icon"],link[rel="apple-touch-icon"]').forEach(function(l){var h=l.getAttribute("href")||"",n=h.replace(/(pulse-(?:icon|touch))-(?:dark|light)/,"$1-"+k);if(n!==h)l.setAttribute("href",n);});}`;

/**
 * Den nye visningen velges her, etter at studio.js har satt data-stil og data-base. Uten data-theme gjelder utseendet
 * fra settet (se broen nederst i globals.css). Den gamle visningen går rett videre til det lagrede temaet, slik det var.
 */
/** Pre-paint: applies stored theme, ground color (FOUC-free), theme-color meta, motion, sidebar state, and icon variant before first render. */
export function themeScript(): string {
  return `(function(){try{
var valid=${JSON.stringify(VALID_THEMES)};
var bgMap=${JSON.stringify(THEME_BG)};
var raw=localStorage.getItem(${JSON.stringify(THEME_KEY)});
if(!raw||valid.indexOf(raw)===-1){
  var leg=localStorage.getItem(${JSON.stringify(LEGACY_THEME_KEY)});
  if(leg&&valid.indexOf(leg)!==-1){raw=leg;try{localStorage.setItem(${JSON.stringify(THEME_KEY)},raw);}catch(_){}}
}
var t=raw&&valid.indexOf(raw)!==-1?raw:${JSON.stringify(DEFAULT_THEME)};
var isDark=t==="dark"||t==="paper";
var bg=bgMap[t]||bgMap[${JSON.stringify(DEFAULT_THEME)}];
var d=document.documentElement;
var ny=location.port===${JSON.stringify(NY_PORT)};
d.setAttribute("data-visning",ny?"ny":"gammel");
if(ny){d.setAttribute("data-gammel",location.protocol+"//"+location.hostname+":"+${JSON.stringify(GAMMEL_PORT)});}
d.setAttribute("lang",ny?"nb":"en");
var studio=false;
if(ny){
  var f=localStorage.getItem(${JSON.stringify(FARGER_KEY)});
  studio=valid.indexOf(f)===-1;
  if(!d.getAttribute("data-stil")){d.setAttribute("data-stil","terminal");d.setAttribute("data-base","mork");}
  if(studio){isDark=d.getAttribute("data-base")!=="lys";bg="";}
  else{t=f;isDark=t==="dark"||t==="paper";bg=bgMap[t];}
}
if(studio){d.removeAttribute("data-theme");}else{d.setAttribute("data-theme",t);}
d.classList.toggle("dark",isDark);
d.style.colorScheme=isDark?"dark":"light";
d.style.backgroundColor=bg;
var meta=document.querySelector('meta[name="theme-color"]');
if(!meta){meta=document.createElement("meta");meta.setAttribute("name","theme-color");if(document.head){document.head.appendChild(meta);}}
if(meta&&bg){meta.setAttribute("content",bg);}
if(localStorage.getItem(${JSON.stringify(MOTION_KEY)})==="off"){d.setAttribute("data-motion","off");}else{d.removeAttribute("data-motion");}
var col=localStorage.getItem(${JSON.stringify(SIDEBAR_COLLAPSED_KEY)});
if(col==="1"||col==="true"){d.setAttribute("data-sidebar-collapsed","true");}else{d.removeAttribute("data-sidebar-collapsed");}
(${ICON_SWAP})(isDark?"dark":"light");
}catch(e){}})()`;
}
