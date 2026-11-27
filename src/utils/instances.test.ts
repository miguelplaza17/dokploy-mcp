import { describe, expect, it } from "vitest";
import {
  envPrefixFor,
  InstanceSelection,
  type InstanceSettings,
  loadInstanceSettings,
  loadInstances,
} from "./instances.js";

describe("loadInstances", () => {
  it("keeps the single-instance variables working as 'default'", () => {
    expect(loadInstances({ DOKPLOY_URL: "https://a.example", DOKPLOY_API_KEY: "k" })).toEqual([
      { name: "default", url: "https://a.example", apiKey: "k" },
    ]);
  });

  it("names the single instance with DOKPLOY_INSTANCE_NAME", () => {
    const [instance] = loadInstances({
      DOKPLOY_URL: "https://a.example",
      DOKPLOY_API_KEY: "k",
      DOKPLOY_INSTANCE_NAME: "Prod",
    });
    expect(instance.name).toBe("prod");
  });

  it("reads each instance from DOKPLOY_<NAME>_URL and _API_KEY", () => {
    const instances = loadInstances({
      DOKPLOY_INSTANCES: "acronomus, my-prod",
      DOKPLOY_ACRONOMUS_URL: "https://a.example",
      DOKPLOY_ACRONOMUS_API_KEY: "ka",
      DOKPLOY_MY_PROD_URL: "https://p.example",
      DOKPLOY_MY_PROD_API_KEY: "kp",
    });
    expect(instances).toEqual([
      { name: "acronomus", url: "https://a.example", apiKey: "ka" },
      { name: "my-prod", url: "https://p.example", apiKey: "kp" },
    ]);
  });

  it("says which variable is missing", () => {
    expect(() =>
      loadInstances({ DOKPLOY_INSTANCES: "latvs", DOKPLOY_LATVS_URL: "https://l.example" }),
    ).toThrow("DOKPLOY_LATVS_API_KEY");
  });

  it("requires DOKPLOY_URL without DOKPLOY_INSTANCES", () => {
    expect(() => loadInstances({})).toThrow("DOKPLOY_URL");
  });

  it("rejects names that collide in the env prefix", () => {
    expect(() =>
      loadInstances({
        DOKPLOY_INSTANCES: "my-prod,my_prod",
        DOKPLOY_MY_PROD_URL: "u",
        DOKPLOY_MY_PROD_API_KEY: "k",
      }),
    ).toThrow("both map to");
  });

  it("rejects invalid names", () => {
    expect(() => loadInstances({ DOKPLOY_INSTANCES: "bad name" })).toThrow("Invalid instance");
  });

  it("maps names to env prefixes", () => {
    expect(envPrefixFor("my-prod")).toBe("DOKPLOY_MY_PROD");
  });
});

describe("loadInstanceSettings", () => {
  const base = { DOKPLOY_URL: "https://a.example", DOKPLOY_API_KEY: "k" };

  it("defaults to 30 idle minutes", () => {
    const settings = loadInstanceSettings(base);
    expect(settings.ttlMs).toBe(30 * 60_000);
    expect(settings.ttlMode).toBe("idle");
  });

  it("reads the TTL and mode", () => {
    const settings = loadInstanceSettings({
      ...base,
      DOKPLOY_INSTANCE_TTL_MINUTES: "5",
      DOKPLOY_INSTANCE_TTL_MODE: "fixed",
    });
    expect(settings.ttlMs).toBe(5 * 60_000);
    expect(settings.ttlMode).toBe("fixed");
  });

  it("rejects a bad TTL or mode", () => {
    expect(() => loadInstanceSettings({ ...base, DOKPLOY_INSTANCE_TTL_MINUTES: "x" })).toThrow();
    expect(() => loadInstanceSettings({ ...base, DOKPLOY_INSTANCE_TTL_MODE: "y" })).toThrow();
  });
});

describe("InstanceSelection", () => {
  const MINUTE = 60_000;
  const instances = [
    { name: "acronomus", url: "https://a.example", apiKey: "ka" },
    { name: "latvs", url: "https://l.example", apiKey: "kl" },
  ];

  function make(overrides: Partial<InstanceSettings> = {}) {
    let now = 0;
    const selection = new InstanceSelection(
      { instances, ttlMs: 30 * MINUTE, ttlMode: "idle", ...overrides },
      () => now,
    );
    return { selection, advance: (ms: number) => (now += ms) };
  }

  it("asks for a selection when there are several instances", () => {
    const { selection } = make();
    const result = selection.resolve();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("none-selected");
  });

  it("resolves to the selected instance", () => {
    const { selection } = make();
    selection.select("LATVS");
    const result = selection.resolve();
    expect(result.ok && result.instance.name).toBe("latvs");
  });

  it("rejects unknown names", () => {
    const { selection } = make();
    expect(() => selection.select("nope")).toThrow("Unknown instance");
  });

  it("expires after the TTL without use", () => {
    const { selection, advance } = make();
    selection.select("acronomus");
    advance(30 * MINUTE);
    const result = selection.resolve();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
    expect(selection.resolve().ok).toBe(false);
  });

  it("renews on every call in idle mode", () => {
    const { selection, advance } = make();
    selection.select("acronomus");
    advance(20 * MINUTE);
    expect(selection.resolve().ok).toBe(true);
    advance(20 * MINUTE);
    expect(selection.resolve().ok).toBe(true);
  });

  it("does not renew in fixed mode", () => {
    const { selection, advance } = make({ ttlMode: "fixed" });
    selection.select("acronomus");
    advance(20 * MINUTE);
    expect(selection.resolve().ok).toBe(true);
    advance(10 * MINUTE);
    expect(selection.resolve().ok).toBe(false);
  });

  it("never expires with a TTL of 0", () => {
    const { selection, advance } = make({ ttlMs: 0 });
    selection.select("latvs");
    advance(10_000 * MINUTE);
    expect(selection.resolve().ok).toBe(true);
    expect(selection.state().expiresAt).toBeNull();
  });

  it("needs no selection with a single instance", () => {
    const selection = new InstanceSelection({
      instances: [instances[0]],
      ttlMs: MINUTE,
      ttlMode: "idle",
    });
    const result = selection.resolve();
    expect(result.ok && result.instance.name).toBe("acronomus");
    expect(selection.state().implicit).toBe(true);
  });
});
