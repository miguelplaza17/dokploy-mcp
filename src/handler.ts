import type { ToolDefinition } from "./types.js";
import { getApiClient } from "./utils/apiClient.js";
import { getServerErrorMessage } from "./utils/apiError.js";
import { getClientConfig } from "./utils/clientConfig.js";
import { envPrefixFor, type InstanceSelection } from "./utils/instances.js";
import { createLogger } from "./utils/logger.js";
import { redactSensitive } from "./utils/redactSensitive.js";
import { ResponseFormatter } from "./utils/responseFormatter.js";

const logger = createLogger("ToolHandler");

export function createHandler(tool: ToolDefinition, selection: InstanceSelection) {
  return async (input: Record<string, unknown>) => {
    const { redactEnv, redactFields } = getClientConfig();
    const redact = <T>(value: T): T => (redactEnv ? redactSensitive(value, redactFields) : value);

    const resolution = selection.resolve();
    if (!resolution.ok) {
      return ResponseFormatter.error(resolution.message);
    }
    const { instance } = resolution;
    const apiClient = getApiClient(instance);
    const on = selection.isSingle ? "" : ` on instance "${instance.name}"`;

    try {
      logger.info(`Executing tool: ${tool.name}`, {
        instance: instance.name,
        input: redact(input),
      });

      const response =
        tool.method === "GET"
          ? await apiClient.get(tool.path, { params: input })
          : await apiClient.post(tool.path, input);

      return ResponseFormatter.success(
        `${tool.name} completed successfully${on}`,
        redact(response.data),
      );
    } catch (error) {
      logger.error(`Tool execution failed: ${tool.name}`, {
        error: error instanceof Error ? error.message : "Unknown error",
      });

      if (error instanceof Error) {
        if (error.message.includes("401") || error.message.includes("Unauthorized")) {
          return ResponseFormatter.error(
            `Authentication failed for ${tool.name}${on}`,
            selection.isSingle
              ? "Please check your DOKPLOY_API_KEY configuration"
              : `Please check ${envPrefixFor(instance.name)}_API_KEY`,
          );
        }
        if (error.message.includes("404") || error.message.includes("Not Found")) {
          return ResponseFormatter.error(
            "Resource not found",
            `The requested resource for ${tool.name} could not be found${on}`,
          );
        }
      }

      const serverMessage = getServerErrorMessage(error);
      if (serverMessage) {
        return ResponseFormatter.error(on ? `[${instance.name}] ${serverMessage}` : serverMessage);
      }

      return ResponseFormatter.error(
        `Failed to execute ${tool.name}${on}`,
        `Error: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  };
}
