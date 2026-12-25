/**
 * Typed Workshop Module API (`F-125`).
 *
 * Modules run inside an opaque-origin `<iframe sandbox="allow-scripts">`
 * (never `allow-same-origin`) with CSP `connect-src 'none'`.
 * Only `"workshop"` and `"kit"` imports are permitted.
 */

declare module "workshop" {
  export type AllowedDataSource =
    | "pulse.health"
    | "pulse.usage"
    | "pulse.work"
    | "pulse.telos"
    | "pulse.wishes"
    | "pulse.jobs"
    | "pulse.traffic"
    | "pulse.security"
    | "pulse.freshness"
    | "markdown.note";

  export interface WorkshopLimitsSpec {
    readonly MAX_TREE_DEPTH: 6;
    readonly MAX_NODES: 60;
    readonly MAX_BLOCKS: 24;
    readonly MAX_CHILDREN_PER_NODE: 12;
    readonly MAX_LAYOUT_BYTES: 65536;
    readonly MAX_PROPS_BYTES: 8192;
    readonly MAX_MODULE_BYTES: 65536;
    readonly MAX_RECIPE_BYTES: 16384;
    readonly MAX_DATA_SOURCES_PER_CALL: 12;
    readonly MAX_UNDO_STEPS: 50;
    readonly MAX_REPORTS_PER_REQUEST: 30;
    readonly MAX_REPORTS_RETAINED: 100;
    readonly REPORT_RETENTION_DAYS: 14;
    readonly EMERGENCY_RESET_SHORTCUT: "ctrl+alt+shift+r";
  }

  export interface WorkshopDataRequest {
    id?: string;
    source: AllowedDataSource;
    query?: Record<string, unknown>;
  }

  export interface WorkshopDataResult {
    id?: string;
    source: AllowedDataSource;
    ok: boolean;
    fetchedAt: string;
    available: boolean;
    empty: boolean;
    metrics?: Record<string, number | string | boolean | null>;
    rows?: Array<Record<string, unknown>>;
    content?: string;
    error?: string;
  }

  export interface WorkshopThemeTokens {
    readonly theme:
      | "light-green"
      | "dark"
      | "light"
      | "light-pink"
      | "paper"
      | "paper-light";
    readonly vars: Record<string, string>;
  }

  export interface WorkshopFilterState {
    period?: "7d" | "30d" | "90d" | "ytd";
    search?: string;
    selectedKey?: string;
  }

  export interface WorkshopBlockContext<TProps = Record<string, unknown>> {
    readonly blockId: string;
    readonly workshopId: string;
    readonly moduleSlug: string;
    readonly version: number;
    readonly props: Readonly<TProps>;
    readonly theme: WorkshopThemeTokens;
    readonly filters: Readonly<WorkshopFilterState>;
    /** Read-only postMessage bridge to POST /api/workshop/:id/data (max 12 sources/call). */
    fetchData(requests: readonly WorkshopDataRequest[]): Promise<WorkshopDataResult[]>;
    /** Publish shared filter updates to sibling blocks. */
    emitFilter(next: Partial<WorkshopFilterState>): void;
    /** Trigger a whitelisted Workshop command (subject to userActivation guard). */
    runCommand(command: string, payload?: Record<string, unknown>): Promise<void>;
  }

  export interface WorkshopBlockDefinition<TProps = Record<string, unknown>> {
    readonly title?: string;
    readonly description?: string;
    render(root: HTMLElement, ctx: WorkshopBlockContext<TProps>): void | Promise<void>;
  }

  export function defineBlock<TProps = Record<string, unknown>>(
    def: WorkshopBlockDefinition<TProps>,
  ): WorkshopBlockDefinition<TProps>;
}

declare module "kit" {
  export type KitTone =
    | "ink"
    | "muted"
    | "surface"
    | "border"
    | "accent"
    | "ok"
    | "warn"
    | "err"
    | "viz-1"
    | "viz-2"
    | "viz-3"
    | "viz-4"
    | "viz-5"
    | "viz-6"
    | "viz-7"
    | "viz-8";

  export type KitChild = Node | string | number | boolean | null | undefined | readonly KitChild[];

  export interface KitAttrs {
    className?: string;
    id?: string;
    role?: string;
    title?: string;
    style?: Record<string, string | number | undefined>;
    dataset?: Record<string, string | number | boolean | undefined>;
    onClick?: (event: MouseEvent) => void;
    onChange?: (event: Event) => void;
    onInput?: (event: Event) => void;
    [key: string]: unknown;
  }

  export interface KitKpiOptions {
    label: string;
    value: string | number;
    delta?: string;
    tone?: KitTone;
    hint?: string;
    sensitive?: boolean;
  }

  export interface KitTableColumn {
    key: string;
    label: string;
    align?: "left" | "right";
  }

  export interface KitTableOptions {
    columns: readonly KitTableColumn[];
    rows: ReadonlyArray<Record<string, unknown>>;
    emptyText?: string;
  }

  export interface KitLintIssue {
    kind: "hex-colour" | "heavy-font" | "small-text" | "empty" | "overflow";
    message: string;
    selector?: string;
  }

  /** Resolves a semantic tone to a CSS variable reference (never raw hex). */
  export function tone(name: KitTone): string;

  /** Builds a DOM element strictly via createElement/textContent (never innerHTML). */
  export function h(tag: string, attrs?: KitAttrs | null, ...children: KitChild[]): HTMLElement;

  /** Builds an SVG element via createElementNS/textContent (never innerHTML). */
  export function svg(tag: string, attrs?: KitAttrs | null, ...children: KitChild[]): SVGElement;

  /** Renders a flat KPI tile following LifeOS design tokens. */
  export function kpi(opts: KitKpiOptions): HTMLElement;

  /** Renders a wrapping data table using textContent only. */
  export function table(opts: KitTableOptions): HTMLElement;

  /** Renders safe basic Markdown strictly through DOM nodes (never innerHTML). */
  export function markdown(source: string): HTMLElement;

  /** Applies active 6-theme CSS variables onto the sandbox document. */
  export function applyThemeVars(vars: Record<string, string>): void;

  /** Clears all child nodes of a container safely without innerHTML. */
  export function clear(el: Element): void;

  /** Runs runtime design-lint checks inside the sandbox DOM. */
  export function lintDomDesign(root: HTMLElement): KitLintIssue[];
}
