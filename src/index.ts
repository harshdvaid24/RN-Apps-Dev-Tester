#!/usr/bin/env node
// rn-cli-orchestrator-mcp — MCP stdio server entry.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { registerAllTools } from "./tools/register.js";
import { log } from "./utils/logger.js";

interface RegisteredTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  handler: (args: unknown) => Promise<unknown>;
}

class ToolRegistry {
  readonly tools: RegisteredTool[] = [];

  // Adapter that mimics the higher-level @modelcontextprotocol/sdk McpServer
  // ergonomic API used in `tools/register.ts`. This decouples our tool code
  // from the exact SDK surface, since the published SDK has shifted between
  // a class with `.tool(...)` and a low-level Server requiring schema handlers.
  tool(
    name: string,
    description: string,
    schema: Record<string, unknown>,
    handler: (args: unknown) => Promise<unknown>,
  ) {
    this.tools.push({ name, description, schema, handler });
  }
}

function zodSchemaToJson(input: Record<string, unknown>): {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
} {
  // Best-effort introspection of a zod-shape map. We keep the JSON Schema
  // shallow — sufficient for MCP clients to render a reasonable input form.
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, val] of Object.entries(input)) {
    const zod = val as { _def?: { typeName?: string; innerType?: { _def?: { typeName?: string } } }; description?: string };
    const inner = zod?._def?.innerType?._def?.typeName ?? zod?._def?.typeName ?? "ZodAny";
    const optional = zod?._def?.typeName === "ZodOptional";
    const baseType = ((): string => {
      switch (inner) {
        case "ZodString":
          return "string";
        case "ZodNumber":
          return "number";
        case "ZodBoolean":
          return "boolean";
        case "ZodArray":
          return "array";
        case "ZodObject":
          return "object";
        default:
          return "string";
      }
    })();
    properties[key] = {
      type: baseType,
      ...(zod?.description ? { description: zod.description } : {}),
    };
    if (!optional) required.push(key);
  }
  return { type: "object", properties, required };
}

async function main() {
  const registry = new ToolRegistry();
  // Our `tools/register.ts` only uses `.tool(name, desc, schema, handler)` —
  // we satisfy that surface here without requiring the full McpServer class.
  registerAllTools(registry as never);

  const server = new Server(
    { name: "rn-cli-orchestrator-mcp", version: "0.2.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: registry.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: zodSchemaToJson(t.schema),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    const tool = registry.tools.find((t) => t.name === name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    }
    try {
      const result = (await tool.handler(args ?? {})) as {
        content: { type: "text"; text: string }[];
        isError?: boolean;
      };
      return result;
    } catch (err) {
      log.error("tool failed", { name, error: (err as Error).message });
      return {
        isError: true,
        content: [
          { type: "text", text: JSON.stringify({ error: (err as Error).message }) },
        ],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("rn-cli-orchestrator-mcp ready", { tools: registry.tools.length });
}

main().catch((err) => {
  log.error("fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
