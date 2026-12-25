/**
 * Observer-mode route classification — derived directly from `nav-manifest.ts`
 * so every existing and newly added route is explicitly classified in one place.
 *
 *   full — the page is personal data throughout: blur the entire main content.
 *   fine — mixed page: structure stays visible, elements marked [data-sensitive]
 *          blur individually.
 *   open — system/infra page safe to show: no blur at all.
 *
 * Unlisted routes FAIL CLOSED to "full": a new page someone forgets to classify
 * errs private, never public. Matching is by longest route prefix on path
 * segments, so /memory/graph can differ from /memory.
 */

import {
  normalizeRoutePath,
  observerScopesMap,
  type ObserverScope,
} from "./nav-manifest";

export type { ObserverScope };

const SCOPES: Readonly<Record<string, ObserverScope>> = Object.freeze({
  ...observerScopesMap(),
});

export function getObserverScopes(): Readonly<Record<string, ObserverScope>> {
  return SCOPES;
}

export function observerScopeFor(pathname: string): ObserverScope {
  const clean = normalizeRoutePath(pathname);
  if (SCOPES[clean]) return SCOPES[clean];
  // Longest matching prefix on segment boundaries
  const segments = clean.split("/").filter(Boolean);
  for (let i = segments.length - 1; i > 0; i--) {
    const prefix = "/" + segments.slice(0, i).join("/");
    if (SCOPES[prefix]) return SCOPES[prefix];
  }
  return "full"; // fail closed
}

/** Serialized for the pre-paint inline script in layout.tsx. */
export function observerScopeScript(): string {
  return `(function(){try{
var on=localStorage.getItem("pulse-observer-mode")==="1";
var m=${JSON.stringify(SCOPES)};
var raw=location.pathname||"/";
var p=raw.split(/[?#]/,1)[0].replace(/\\/+$/,"")||"/";
var s=m[p];
if(!s){var seg=p.split("/").filter(Boolean);for(var i=seg.length-1;i>0;i--){var pre="/"+seg.slice(0,i).join("/");if(m[pre]){s=m[pre];break;}}}
if(!s)s="full";
var d=document.documentElement;
if(on)d.classList.add("observer-active");
d.setAttribute("data-observer-scope",s);
}catch(e){}})()`;
}
