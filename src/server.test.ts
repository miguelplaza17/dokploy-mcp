import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const apiGet = vi.fn();
const apiPost = vi.fn();
const getApiClient = vi.fn(() => ({ get: apiGet, post: apiPost }));

vi.mock("./utils/apiClient.js", () => ({ getApiClient }));

const { createServer } = await import("./server.js");
const { generatedTools } = await import("./generated/tools.js");

function countByTags(tags: string[]): number {
  const wanted = new Set(tags.map((tag) => tag.toLowerCase()));
  return generatedTools.filter((tool) => wanted.has(tool.tag.toLowerCase())).length;
}

const SINGLE = {
  instances: [{ name: "default", url: "https://one.example", apiKey: "k1" }],
  ttlMs: 30 * 60_000,
  ttlMode: "idle" as const,
};

describe("MCP server tools/list", () => {
  const toolsetEnvVars = ["DOKPLOY_ENABLED_TAGS", "DOKPLOY_DISABLED_TAGS", "DOKPLOY_TOOL_PRESET"];

  afterEach(() => {
    for (const envVar of toolsetEnvVars) {
      delete process.env[envVar];
    }
  });

  async function getToolList() {
    const tools = await getAllTools();
    // The instance tools are always loaded; the filter tests look at API tools.
    return tools.filter((tool) => !tool.name.startsWith("dokploy-"));
  }

  async function getAllTools() {
    const server = createServer({ instanceSettings: SINGLE });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  }

  it("always loads dokploy-list-instances, even with a preset", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "minimal";
    const names = (await getAllTools()).map((tool) => tool.name);
    expect(names).toContain("dokploy-list-instances");
    expect(names).not.toContain("dokploy-use-instance");
  });

  it("returns tools", async () => {
    const tools = await getToolList();
    expect(tools.length).toBeGreaterThan(0);
  });

  it("returns all tools by default", async () => {
    const tools = await getToolList();
    expect(tools).toHaveLength(generatedTools.length);
  });

  it("supports DOKPLOY_TOOL_PRESET=minimal for clients sensitive to large toolsets", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "minimal";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(countByTags(["project", "application"]));
    expect(tags).toEqual(new Set(["application", "project"]));
  });

  it("supports DOKPLOY_TOOL_PRESET=core for common application workflows", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "core";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(countByTags(["project", "server", "application"]));
    expect(tags).toEqual(new Set(["application", "project", "server"]));
  });

  it("lets DOKPLOY_ENABLED_TAGS override presets", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "core";
    process.env.DOKPLOY_ENABLED_TAGS = "project,application";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(countByTags(["project", "application"]));
    expect(tags).toEqual(new Set(["application", "project"]));
  });

  it("excludes DOKPLOY_DISABLED_TAGS after selecting tools", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "deploy";
    process.env.DOKPLOY_DISABLED_TAGS = "domain,deployment";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(
      countByTags(["project", "environment", "server", "application", "compose"]),
    );
    expect(tags.has("domain")).toBe(false);
    expect(tags.has("deployment")).toBe(false);
  });

  it("falls back to all tools for an unknown preset", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "unknown";

    const tools = await getToolList();

    expect(tools).toHaveLength(generatedTools.length);
  });

  it("every tool inputSchema has $schema set to draft 2020-12", async () => {
    const tools = await getToolList();
    for (const tool of tools) {
      const schema = tool.inputSchema as Record<string, unknown>;
      expect(schema.$schema, `Tool "${tool.name}" is missing $schema or has wrong draft`).toBe(
        "https://json-schema.org/draft/2020-12/schema",
      );
    }
  });

  it("no tool inputSchema contains any $schema key at nested levels", async () => {
    const tools = await getToolList();

    function findNestedSchemaKeys(obj: unknown, path = ""): string[] {
      if (obj === null || typeof obj !== "object") return [];
      if (Array.isArray(obj)) {
        return obj.flatMap((item, i) => findNestedSchemaKeys(item, `${path}[${i}]`));
      }
      const record = obj as Record<string, unknown>;
      const found: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        const currentPath = path ? `${path}.${key}` : key;
        if (key === "$schema" && path !== "") found.push(currentPath);
        found.push(...findNestedSchemaKeys(value, currentPath));
      }
      return found;
    }

    for (const tool of tools) {
      const found = findNestedSchemaKeys(tool.inputSchema);
      expect(
        found,
        `Tool "${tool.name}" has nested $schema keys at: ${found.join(", ")}`,
      ).toHaveLength(0);
    }
  });

  it("no tool inputSchema exposes regex lookaround patterns", async () => {
    const tools = await getToolList();

    function findLookaroundPatterns(obj: unknown, path = ""): string[] {
      if (obj === null || typeof obj !== "object") return [];
      if (Array.isArray(obj)) {
        return obj.flatMap((item, i) => findLookaroundPatterns(item, `${path}[${i}]`));
      }

      const record = obj as Record<string, unknown>;
      const found: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        const currentPath = path ? `${path}.${key}` : key;
        if (key === "pattern" && typeof value === "string" && /\(\?<?[=!]/.test(value)) {
          found.push(currentPath);
        }
        found.push(...findLookaroundPatterns(value, currentPath));
      }
      return found;
    }

    for (const tool of tools) {
      const found = findLookaroundPatterns(tool.inputSchema);
      expect(
        found,
        `Tool "${tool.name}" exposes provider-incompatible lookaround patterns at: ${found.join(", ")}`,
      ).toHaveLength(0);
    }
  });

  it("no tool inputSchema exposes patterns invalid under strict regex syntax", async () => {
    const tools = await getToolList();

    function findStrictInvalidPatterns(obj: unknown, path = ""): string[] {
      if (obj === null || typeof obj !== "object") return [];
      if (Array.isArray(obj)) {
        return obj.flatMap((item, i) => findStrictInvalidPatterns(item, `${path}[${i}]`));
      }

      const record = obj as Record<string, unknown>;
      const found: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        const currentPath = path ? `${path}.${key}` : key;
        if (key === "pattern" && typeof value === "string") {
          try {
            new RegExp(value, "v");
          } catch {
            found.push(`${currentPath}: ${value}`);
          }
        }
        found.push(...findStrictInvalidPatterns(value, currentPath));
      }
      return found;
    }

    for (const tool of tools) {
      const found = findStrictInvalidPatterns(tool.inputSchema);
      expect(
        found,
        `Tool "${tool.name}" exposes provider-incompatible patterns at: ${found.join(", ")}`,
      ).toHaveLength(0);
    }
  });

  it("all tools have name, inputSchema with type=object", async () => {
    const tools = await getToolList();
    for (const tool of tools) {
      expect(tool.name, "tool is missing name").toBeTruthy();
      expect(tool.inputSchema, `tool "${tool.name}" is missing inputSchema`).toBeDefined();
      expect(
        (tool.inputSchema as Record<string, unknown>).type,
        `tool "${tool.name}" inputSchema is missing type`,
      ).toBe("object");
    }
  });
});

describe("multiple Dokploy instances", () => {
  const MULTI = {
    instances: [
      { name: "acronomus", url: "https://a.example", apiKey: "ka" },
      { name: "latvs", url: "https://l.example", apiKey: "kl" },
    ],
    ttlMs: 30 * 60_000,
    ttlMode: "idle" as const,
  };

  async function connect(settings = MULTI) {
    const server = createServer({ instanceSettings: settings });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
    return client;
  }

  function text(result: unknown): Record<string, unknown> {
    const content = (result as { content: { text: string }[] }).content;
    return JSON.parse(content[0].text);
  }

  afterEach(() => {
    apiGet.mockReset();
    getApiClient.mockClear();
  });

  it("exposes dokploy-use-instance with the configured names", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const useTool = tools.find((tool) => tool.name === "dokploy-use-instance");
    expect(useTool).toBeDefined();
    const props = useTool?.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.instance.enum).toEqual(["acronomus", "latvs"]);
    await client.close();
  });

  it("refuses API tools until an instance is selected", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "project-all", arguments: {} });
    expect(result.isError).toBe(true);
    expect(String(text(result).error)).toContain("dokploy-use-instance");
    expect(apiGet).not.toHaveBeenCalled();
    await client.close();
  });

  it("sends API calls to the selected instance", async () => {
    apiGet.mockResolvedValue({ data: [] });
    const client = await connect();

    await client.callTool({ name: "dokploy-use-instance", arguments: { instance: "latvs" } });
    const result = await client.callTool({ name: "project-all", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(getApiClient).toHaveBeenLastCalledWith(MULTI.instances[1]);
    expect(String(text(result).message)).toContain('"latvs"');
    await client.close();
  });

  it("keeps the selection per MCP session", async () => {
    apiGet.mockResolvedValue({ data: [] });
    const first = await connect();
    const second = await connect();

    await first.callTool({ name: "dokploy-use-instance", arguments: { instance: "acronomus" } });
    const other = await second.callTool({ name: "project-all", arguments: {} });

    expect(other.isError).toBe(true);
    await first.close();
    await second.close();
  });

  it("uses the only instance without a selection", async () => {
    apiGet.mockResolvedValue({ data: [] });
    const client = await connect(SINGLE);
    const result = await client.callTool({ name: "project-all", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(getApiClient).toHaveBeenLastCalledWith(SINGLE.instances[0]);
    await client.close();
  });
});
