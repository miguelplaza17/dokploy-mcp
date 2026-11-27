import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import type { InstanceSelection } from "./utils/instances.js";
import { ResponseFormatter } from "./utils/responseFormatter.js";

export const USE_INSTANCE_TOOL = "dokploy-use-instance";
export const LIST_INSTANCES_TOOL = "dokploy-list-instances";

type InstanceTool = Omit<ToolDefinition, "method" | "path" | "tag"> & {
  handler: (
    input: Record<string, unknown>,
  ) => Promise<ReturnType<typeof ResponseFormatter.success>>;
};

function describeExpiry(selection: InstanceSelection): string {
  const minutes = selection.ttlMinutes();
  if (minutes === 0) return "The selection does not expire.";
  return selection.ttlMode === "idle"
    ? `The selection expires after ${minutes} minutes without Dokploy calls.`
    : `The selection expires ${minutes} minutes after it is made.`;
}

/**
 * Tools that pick which Dokploy instance the API tools act on. Always loaded,
 * whatever DOKPLOY_TOOL_PRESET or tag filters say.
 */
export function createInstanceTools(selection: InstanceSelection): InstanceTool[] {
  const names = selection.names as [string, ...string[]];

  const listTool: InstanceTool = {
    name: LIST_INSTANCES_TOOL,
    description:
      "List the configured Dokploy instances and which one the Dokploy tools are using in this conversation.",
    schema: z.object({}),
    annotations: {
      title: "List Dokploy Instances",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async () => {
      const state = selection.state();
      return ResponseFormatter.success(
        state.instance
          ? `Dokploy tools are using instance "${state.instance.name}"`
          : `No instance selected; call ${USE_INSTANCE_TOOL} before any other Dokploy tool`,
        {
          active: state.instance?.name ?? null,
          expiresAt: state.expiresAt,
          selectionRequired: !selection.isSingle,
          expiry: describeExpiry(selection),
          instances: selection.instances.map(({ name, url }) => ({ name, url })),
        },
      );
    },
  };

  if (selection.isSingle) {
    return [listTool];
  }

  const useTool: InstanceTool = {
    name: USE_INSTANCE_TOOL,
    description: `Choose which Dokploy instance (${names.join(", ")}) every other Dokploy tool acts on in this conversation. Call it before the first Dokploy tool, and again to switch. ${describeExpiry(selection)}`,
    schema: z.object({
      instance: z.enum(names).describe("Name of the Dokploy instance to use"),
    }),
    annotations: {
      title: "Use Dokploy Instance",
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (input) => {
      try {
        const instance = selection.select(String(input.instance ?? ""));
        const state = selection.state();
        return ResponseFormatter.success(
          `Dokploy tools now act on instance "${instance.name}" (${instance.url})`,
          {
            active: instance.name,
            url: instance.url,
            expiresAt: state.expiresAt,
            expiry: describeExpiry(selection),
          },
        );
      } catch (error) {
        return ResponseFormatter.error(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [useTool, listTool];
}
