/**
 * Multiple Dokploy instances.
 *
 * Instances are configured only through environment variables:
 *
 *   DOKPLOY_INSTANCES=acronomus,latvs
 *   DOKPLOY_ACRONOMUS_URL=https://dokploy.acronomus.example
 *   DOKPLOY_ACRONOMUS_API_KEY=...
 *   DOKPLOY_LATVS_URL=https://dokploy.latvs.example
 *   DOKPLOY_LATVS_API_KEY=...
 *
 * Without DOKPLOY_INSTANCES the original single-instance variables
 * (DOKPLOY_URL + DOKPLOY_API_KEY) still work, as an instance named "default"
 * (or DOKPLOY_INSTANCE_NAME).
 *
 * Which instance the API tools act on is chosen with the dokploy-use-instance
 * tool. The choice belongs to one MCP session (one conversation): stdio runs
 * one process per client connection, and the HTTP/SSE server builds one MCP
 * server per session, so two conversations never share a selection. The
 * selection expires after DOKPLOY_INSTANCE_TTL_MINUTES (default 30).
 */

export interface DokployInstance {
  name: string;
  url: string;
  apiKey: string;
}

export type TtlMode = "idle" | "fixed";

export interface InstanceSettings {
  instances: DokployInstance[];
  /** 0 means the selection never expires. */
  ttlMs: number;
  /** "idle": every API call renews the selection. "fixed": it expires ttl after being chosen. */
  ttlMode: TtlMode;
}

type Env = Record<string, string | undefined>;

const INSTANCE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const DEFAULT_TTL_MINUTES = 30;

/** Env var prefix for an instance name: "my-prod" → "DOKPLOY_MY_PROD". */
export function envPrefixFor(name: string): string {
  return `DOKPLOY_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

function required(env: Env, key: string, context: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Environment variable ${key} is not defined (${context})`);
  }
  return value;
}

export function loadInstances(env: Env = process.env): DokployInstance[] {
  const list = env.DOKPLOY_INSTANCES?.trim();

  if (!list) {
    const name = (env.DOKPLOY_INSTANCE_NAME?.trim() || "default").toLowerCase();
    return [
      {
        name,
        url: required(env, "DOKPLOY_URL", "or set DOKPLOY_INSTANCES for several instances"),
        apiKey: required(env, "DOKPLOY_API_KEY", "or set DOKPLOY_INSTANCES for several instances"),
      },
    ];
  }

  const names = list
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

  if (names.length === 0) {
    throw new Error("Environment variable DOKPLOY_INSTANCES lists no instance names");
  }

  const seenPrefixes = new Map<string, string>();
  const instances: DokployInstance[] = [];

  for (const name of names) {
    if (!INSTANCE_NAME_PATTERN.test(name)) {
      throw new Error(
        `Invalid instance name "${name}" in DOKPLOY_INSTANCES: use letters, digits, "-" and "_"`,
      );
    }

    const prefix = envPrefixFor(name);
    const clash = seenPrefixes.get(prefix);
    if (clash !== undefined) {
      throw new Error(
        `Instance names "${clash}" and "${name}" both map to ${prefix}_*; rename one of them`,
      );
    }
    seenPrefixes.set(prefix, name);

    const context = `instance "${name}" from DOKPLOY_INSTANCES`;
    instances.push({
      name,
      url: required(env, `${prefix}_URL`, context),
      apiKey: required(env, `${prefix}_API_KEY`, context),
    });
  }

  return instances;
}

export function loadInstanceSettings(env: Env = process.env): InstanceSettings {
  const rawTtl = env.DOKPLOY_INSTANCE_TTL_MINUTES?.trim();
  const ttlMinutes = rawTtl ? Number(rawTtl) : DEFAULT_TTL_MINUTES;
  if (!Number.isFinite(ttlMinutes) || ttlMinutes < 0) {
    throw new Error(
      "Environment variable DOKPLOY_INSTANCE_TTL_MINUTES must be a number of minutes (0 = never expires)",
    );
  }

  const rawMode = (env.DOKPLOY_INSTANCE_TTL_MODE?.trim().toLowerCase() || "idle") as TtlMode;
  if (rawMode !== "idle" && rawMode !== "fixed") {
    throw new Error('Environment variable DOKPLOY_INSTANCE_TTL_MODE must be "idle" or "fixed"');
  }

  return {
    instances: loadInstances(env),
    ttlMs: ttlMinutes * 60_000,
    ttlMode: rawMode,
  };
}

export type Resolution =
  | { ok: true; instance: DokployInstance }
  | { ok: false; reason: "none-selected" | "expired"; message: string };

export interface SelectionState {
  instance: DokployInstance | null;
  /** ISO time the selection expires, null when there is none or it never expires. */
  expiresAt: string | null;
  /** True when only one instance exists, so no selection is needed. */
  implicit: boolean;
}

/**
 * The instance chosen in one MCP session. Create one per MCP server/session.
 */
export class InstanceSelection {
  private active: DokployInstance | null = null;
  private expiresAtMs: number | null = null;
  private readonly byName: Map<string, DokployInstance>;

  constructor(
    private readonly settings: InstanceSettings,
    private readonly now: () => number = Date.now,
  ) {
    this.byName = new Map(settings.instances.map((instance) => [instance.name, instance]));
  }

  get instances(): DokployInstance[] {
    return this.settings.instances;
  }

  get names(): string[] {
    return this.settings.instances.map((instance) => instance.name);
  }

  get isSingle(): boolean {
    return this.settings.instances.length === 1;
  }

  select(name: string): DokployInstance {
    const instance = this.byName.get(name.trim().toLowerCase());
    if (!instance) {
      throw new Error(`Unknown instance "${name}". Configured: ${this.names.join(", ")}`);
    }
    this.active = instance;
    this.renew();
    return instance;
  }

  clear(): void {
    this.active = null;
    this.expiresAtMs = null;
  }

  /** Instance the next API call should use, or why there is none. */
  resolve(): Resolution {
    if (this.active && this.isExpired()) {
      const expired = this.active.name;
      this.clear();
      if (!this.isSingle) {
        return {
          ok: false,
          reason: "expired",
          message: `The selection of instance "${expired}" expired after ${this.ttlMinutes()} minutes. Call dokploy-use-instance again (configured: ${this.names.join(", ")}).`,
        };
      }
    }

    if (this.active) {
      if (this.settings.ttlMode === "idle") this.renew();
      return { ok: true, instance: this.active };
    }

    const only = this.onlyInstance();
    if (only) {
      return { ok: true, instance: only };
    }

    return {
      ok: false,
      reason: "none-selected",
      message: `No Dokploy instance selected. Call dokploy-use-instance first (configured: ${this.names.join(", ")}).`,
    };
  }

  state(): SelectionState {
    if (this.active && this.isExpired()) this.clear();
    const only = this.onlyInstance();
    if (!this.active && only) {
      return { instance: only, expiresAt: null, implicit: true };
    }
    return {
      instance: this.active,
      expiresAt: this.expiresAtMs === null ? null : new Date(this.expiresAtMs).toISOString(),
      implicit: false,
    };
  }

  ttlMinutes(): number {
    return this.settings.ttlMs / 60_000;
  }

  get ttlMode(): TtlMode {
    return this.settings.ttlMode;
  }

  private onlyInstance(): DokployInstance | undefined {
    return this.isSingle ? this.settings.instances[0] : undefined;
  }

  private renew(): void {
    this.expiresAtMs = this.settings.ttlMs > 0 ? this.now() + this.settings.ttlMs : null;
  }

  private isExpired(): boolean {
    return this.expiresAtMs !== null && this.now() >= this.expiresAtMs;
  }
}
