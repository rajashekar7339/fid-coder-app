import { NOT_IN_SYSTEM } from "../../shared/system-graph";
import { asRecord, optionalNumber, optionalString, requiredString } from "../args";
import type { AppTool, ToolContext } from "../types";

function directionOf(value: string | null): "in" | "out" | "both" {
  return value === "out" || value === "both" ? value : "in";
}

async function read(ctx: ToolContext, run: (system: NonNullable<ToolContext["system"]>) => Promise<string>): Promise<string> {
  if (!ctx.system) return NOT_IN_SYSTEM;
  try {
    return await run(ctx.system);
  } catch (error) {
    return error instanceof Error ? error.message : "The system map is unavailable.";
  }
}

export const systemTools: AppTool[] = [
  {
    name: "system_status",
    description: "Show each repository in this workspace's system: HEAD, dirty, stale, node and edge counts, parse errors, and whether an index is running.",
    parameters: { type: "object", properties: {} },
    handler: (_args, ctx) => read(ctx, (system) => system.status()),
  },
  {
    name: "system_locate",
    description:
      "Find a Java symbol in the system by FQCN, Class#method, Class.method, path:line, or node id. Returns up to 8 rows with path:line. Use this before search_text.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "FQCN, Class#method, Class.method, path:line, or node id." },
        repo: { type: "string", description: "Repository name, when several matches exist." },
        kind: { type: "string", description: "file, class, interface, enum, record, method, constructor, field, or external." },
        limit: { type: "number", description: "Rows to return. Default 8, max 20." },
      },
      required: ["symbol"],
    },
    handler: (args, ctx) => {
      const record = asRecord(args);
      return read(ctx, (system) =>
        system.locate({
          symbol: requiredString(record, "symbol"),
          repo: optionalString(record, "repo") ?? undefined,
          kind: optionalString(record, "kind") ?? undefined,
          limit: optionalNumber(record, "limit", 8),
        }),
      );
    },
  },
  {
    name: "system_related",
    description: "List symbols connected to a node id. direction=in is callers. Default 12 rows, depth 1. Depth 2 stops at 24.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Node id from system_locate." },
        direction: { type: "string", enum: ["in", "out", "both"], description: "Default in." },
        kind: { type: "string", description: "Edge kind: calls, http_calls, extends, implements, depends_on, or injects." },
        depth: { type: "number", description: "1 or 2. Default 1." },
        limit: { type: "number", description: "Rows to return. Default 12, max 24." },
      },
      required: ["id"],
    },
    handler: (args, ctx) => {
      const record = asRecord(args);
      return read(ctx, (system) =>
        system.related({
          id: requiredString(record, "id"),
          direction: directionOf(optionalString(record, "direction")),
          kind: optionalString(record, "kind") ?? undefined,
          depth: optionalNumber(record, "depth", 1),
          limit: optionalNumber(record, "limit", 12),
        }),
      );
    },
  },
  {
    name: "system_path",
    description: "Shortest directed path between two symbols or node ids. At most 8 hops. Use node ids when a name is ambiguous.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source symbol or node id." },
        to: { type: "string", description: "Target symbol or node id." },
        maxHops: { type: "number", description: "Hop cap. Default 8, max 8." },
      },
      required: ["from", "to"],
    },
    handler: (args, ctx) => {
      const record = asRecord(args);
      return read(ctx, (system) =>
        system.path({
          from: requiredString(record, "from"),
          to: requiredString(record, "to"),
          maxHops: optionalNumber(record, "maxHops", 8),
        }),
      );
    },
  },
  {
    name: "system_impact",
    description:
      "Changed symbols in this workspace repository, plus inbound callers in the system. Uses git diff, or paths you pass. At most 15 rows.",
    parameters: {
      type: "object",
      properties: {
        base: { type: "string", description: "Git ref to diff from. Default HEAD." },
        head: { type: "string", description: "Git ref to diff to. Used with base." },
        paths: { type: "array", items: { type: "string" }, description: "Repository-relative files to treat as changed." },
        limit: { type: "number", description: "Rows to return. Default 15, max 15." },
      },
    },
    handler: (args, ctx) => {
      const record = asRecord(args);
      const paths = Array.isArray(record.paths) ? record.paths.filter((item): item is string => typeof item === "string") : undefined;
      return read(ctx, (system) =>
        system.impact({
          base: optionalString(record, "base") ?? undefined,
          head: optionalString(record, "head") ?? undefined,
          paths,
          limit: optionalNumber(record, "limit", 15),
        }),
      );
    },
  },
];
