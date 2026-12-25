export type OperationMethod = "GET" | "POST" | "PATCH" | "DELETE";
export type OperationScope = "read" | "write";

export interface OperationContext {
  actor: string;
  interactive: boolean;
  via?: "http" | "mcp" | "cli" | "automation" | "internal";
  enabledModules?: Record<string, boolean>;
  readOnly?: boolean;
}

export interface OperationDef {
  id: string;
  module: string;
  method: OperationMethod;
  path: string;
  scope: OperationScope;
  confirm: boolean;
  summary: string;
  paramsSchema: Record<string, unknown>;
  handler: (params: Record<string, unknown>, ctx: OperationContext) => Promise<unknown>;
}

export type PublicOperationDef = Omit<OperationDef, "handler">;

export interface McpContentBlock {
  type: "text" | "image" | "resource";
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpToolDef {
  name: string;
  module: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write?: boolean;
  handler: (args: Record<string, unknown>, ctx: OperationContext) => Promise<McpToolResult>;
}

export type PublicMcpToolDef = Omit<McpToolDef, "handler">;

export class OperationError extends Error {
  readonly code: string;
  readonly status: number;
  readonly extra?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    status = 400,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OperationError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const operationRegistry = new Map<string, OperationDef>();
const mcpToolRegistry = new Map<string, McpToolDef>();

function isModuleEnabled(
  moduleName: string,
  enabledModules?: Record<string, boolean>,
): boolean {
  if (!enabledModules) return true;
  if (!moduleName) return true;
  return enabledModules[moduleName] !== false;
}

function toPublicOperation(def: OperationDef): PublicOperationDef {
  return {
    id: def.id,
    module: def.module,
    method: def.method,
    path: def.path,
    scope: def.scope,
    confirm: def.confirm,
    summary: def.summary,
    paramsSchema: def.paramsSchema,
  };
}

function toPublicMcpTool(def: McpToolDef): PublicMcpToolDef {
  return {
    name: def.name,
    module: def.module,
    description: def.description,
    inputSchema: def.inputSchema,
    write: def.write,
  };
}

export function registerOperation(def: OperationDef): void {
  const id = def.id.trim();
  if (!id) throw new Error("OperationDef.id must not be empty");
  if (!def.module.trim()) throw new Error(`OperationDef '${id}' must specify a module`);
  if (!def.path.startsWith("/")) {
    throw new Error(`OperationDef '${id}' path must start with '/'`);
  }
  operationRegistry.set(id, { ...def, id });
}

export function registerOperations(defs: readonly OperationDef[]): void {
  for (const def of defs) {
    registerOperation(def);
  }
}

export function listOperations(
  enabledModules?: Record<string, boolean>,
): PublicOperationDef[] {
  return Array.from(operationRegistry.values())
    .filter((def) => isModuleEnabled(def.module, enabledModules))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(toPublicOperation);
}

export function describeOperation(
  id: string,
  enabledModules?: Record<string, boolean>,
): PublicOperationDef | null {
  const def = operationRegistry.get(id);
  if (!def) return null;
  if (!isModuleEnabled(def.module, enabledModules)) return null;
  return toPublicOperation(def);
}

export async function callOperation(
  id: string,
  params: Record<string, unknown>,
  ctx: OperationContext,
): Promise<unknown> {
  const def = operationRegistry.get(id);
  if (!def) {
    throw new OperationError("operation_not_found", `Unknown operation: ${id}`, 404);
  }

  if (!isModuleEnabled(def.module, ctx.enabledModules)) {
    throw new OperationError(
      "module_disabled",
      `Module '${def.module}' is disabled for operation '${def.id}'`,
      404,
      { module: def.module, operationId: def.id },
    );
  }

  if (ctx.readOnly && def.scope === "write") {
    throw new OperationError(
      "read_only_mode",
      `Write operation '${def.id}' is blocked while read-only mode is active`,
      403,
      { operationId: def.id },
    );
  }

  if (def.confirm && !ctx.interactive) {
    throw new OperationError(
      "confirmation_required",
      `Operation '${def.id}' requires interactive human confirmation. Call request_action to queue it for approval.`,
      403,
      {
        operationId: def.id,
        recommendedTool: "request_action",
        approvalsPath: "/approvals",
      },
    );
  }

  return await def.handler(params ?? {}, ctx);
}

export function registerMcpTool(def: McpToolDef): void {
  const name = def.name.trim();
  if (!name) throw new Error("McpToolDef.name must not be empty");
  if (!def.module.trim()) throw new Error(`McpToolDef '${name}' must specify a module`);
  mcpToolRegistry.set(name, { ...def, name });
}

export function registerMcpTools(defs: readonly McpToolDef[]): void {
  for (const def of defs) {
    registerMcpTool(def);
  }
}

export function listMcpTools(
  enabledModules?: Record<string, boolean>,
): PublicMcpToolDef[] {
  return Array.from(mcpToolRegistry.values())
    .filter((def) => isModuleEnabled(def.module, enabledModules))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(toPublicMcpTool);
}

export function getMcpTool(
  name: string,
  enabledModules?: Record<string, boolean>,
): McpToolDef | null {
  const def = mcpToolRegistry.get(name);
  if (!def) return null;
  if (!isModuleEnabled(def.module, enabledModules)) return null;
  return def;
}

export function clearRegistriesForTest(): void {
  operationRegistry.clear();
  mcpToolRegistry.clear();
}
