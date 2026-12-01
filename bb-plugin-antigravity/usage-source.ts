// The usage-source contract that bb's Provider Usage view discovers through
// `experimental_discoverRpc`. The schemas copy the ones provider-acp registers
// for its own agents; provider-acp lists only providers it owns, so this
// plugin registers the same contract for its Antigravity provider.

import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const planSchema = z.object({
  id: z.string().min(1),
  multiplier: z.number().int().positive().nullable(),
});
const common = {
  plan: planSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};
const windowKind = z.enum(["five-hour", "daily", "weekly", "custom"]);
const windowSchema = z.object({
  kind: windowKind.default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z
    .object({ usedUsdCents: z.number().nonnegative(), limitUsdCents: z.number().positive() })
    .nullable(),
});
const usageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ...common, windows: z.array(windowSchema) }),
  z.object({ status: z.literal("not_installed"), ...common }),
  z.object({ status: z.literal("unauthenticated"), ...common }),
  z.object({ status: z.literal("expired"), ...common }),
  z.object({ status: z.literal("error"), ...common, message: z.string() }),
]);
const accountKey = z.string().min(1).nullable().default(null);
const resourceSchema = z.object({
  accountKey,
  id: z.string().min(1),
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }),
  ]),
});
const listOutput = z.object({
  label: z.string().min(1).optional(),
  resources: z.array(resourceSchema),
});
export const resourceUsageSchema = z.object({
  accountKey,
  observedAt: z.number().int().nonnegative().nullable(),
  usage: usageSchema,
});
export type ResourceUsage = z.infer<typeof resourceUsageSchema>;

const LIST = "provider-usage.v1.listResources";
const GET = "provider-usage.v1.getResource";

export const usageSourceContract = defineRpcContract({
  [LIST]: {
    input: z.object({}),
    output: listOutput,
    experimental_description:
      "Cheap complete inventory of resources owned by this source. Reads local metadata only; never refreshes quota or contacts providers.",
  },
  [GET]: {
    input: z.object({ resourceId: z.string().min(1), refresh: z.boolean() }),
    output: resourceUsageSchema,
    experimental_description:
      "Returns usage for exactly one listed resource. False permits cached observations; true requests a fresh attempt.",
  },
});

const windowExtras = z.object({
  kind: windowKind.catch("custom"),
  model: z.string().nullable().catch(null),
});

/** Turns one provider usage reading (from `sdk.system.usageLimits`) into a resource reading. */
export function toResourceUsage(
  reading: Record<string, unknown> & { status: string },
  previous: ResourceUsage | undefined,
  now: number,
): ResourceUsage {
  const ok = reading.status === "ok" && Array.isArray(reading.windows);
  return resourceUsageSchema.parse({
    accountKey: null,
    observedAt: ok ? now : (previous?.observedAt ?? null),
    usage: {
      accountEmail: null,
      planLabel: null,
      ...reading,
      plan: null,
      ...(ok
        ? {
            windows: (reading.windows as Array<Record<string, unknown>>).map((w, i) => ({
              ...w,
              ...windowExtras.parse(w),
              id: `${i}:${String(w.label)}`,
              cost: w.cost ?? null,
            })),
          }
        : {}),
    },
  });
}

function unavailable(previous: ResourceUsage | undefined, message: string): ResourceUsage {
  return resourceUsageSchema.parse({
    accountKey: null,
    observedAt: previous?.observedAt ?? null,
    usage: { status: "error", accountEmail: null, planLabel: null, message },
  });
}

const CACHE_MS = 60_000;

/** Registers one host-scoped usage resource per machine that offers this provider. */
export function registerUsageSource(bb: BbPluginApi, providerId: string): void {
  const last = new Map<string, ResourceUsage>();
  const inFlight = new Map<string, { refresh: boolean; promise: Promise<ResourceUsage> }>();

  const load = async (resourceId: string, refresh: boolean): Promise<ResourceUsage> => {
    const hostId = resourceId;
    const previous = last.get(resourceId);
    if (!refresh && previous && previous.observedAt !== null && Date.now() - previous.observedAt < CACHE_MS) {
      return previous;
    }
    const host = await bb.sdk.hosts.get({ hostId }).catch((error: unknown) => {
      if (error instanceof Error && "status" in error && error.status === 404) {
        throw new Error("Usage resource no longer exists.");
      }
      throw error;
    });
    if (host.status === "disconnected") return unavailable(previous, "Machine is disconnected.");
    const providers = await bb.sdk.providers.list({ hostId, capability: "usage" });
    if (!providers.some((p) => p.id === providerId)) {
      throw new Error("Usage resource no longer exists.");
    }
    try {
      const readings = (await bb.sdk.system.usageLimits({ hostId, providerId, refresh })) as Record<
        string,
        (Record<string, unknown> & { status: string }) | undefined
      >;
      const reading = readings[providerId];
      if (!reading) throw new Error("Provider returned no usage information.");
      const result = toResourceUsage(reading, previous, Date.now());
      last.set(resourceId, result);
      return result;
    } catch (error) {
      bb.log.warn(`Could not read Antigravity usage on host ${hostId}: ${String(error)}`);
      return unavailable(previous, "Usage could not be collected from this machine.");
    }
  };

  const collect = async (resourceId: string, refresh: boolean): Promise<ResourceUsage> => {
    const running = inFlight.get(resourceId);
    if (running) {
      if (!refresh || running.refresh) return running.promise;
      await running.promise.catch(() => {});
      return collect(resourceId, refresh);
    }
    const promise = load(resourceId, refresh).finally(() => inFlight.delete(resourceId));
    inFlight.set(resourceId, { refresh, promise });
    return promise;
  };

  bb.rpc.register(
    usageSourceContract,
    {
      async [LIST]() {
        const hosts = await bb.sdk.hosts.list();
        const resources = (
          await Promise.all(
            hosts.map(async (host) => {
              const providers = await bb.sdk.providers.list({ hostId: host.id, capability: "usage" });
              return providers
                .filter((p) => p.id === providerId)
                .map((p) => ({
                  id: host.id,
                  accountKey: null,
                  providerId: p.id,
                  label: p.displayName,
                  scope: { kind: "host" as const, hostId: host.id, hostName: host.name },
                }));
            }),
          )
        ).flat();
        const ids = new Set(resources.map((r) => r.id));
        for (const id of last.keys()) if (!ids.has(id)) last.delete(id);
        return { resources };
      },
      [GET]: ({ resourceId, refresh }) => collect(resourceId, refresh),
    },
    {
      experimental_discoverable: true,
      experimental_description: "Host-local Google Antigravity usage, read through `agy /usage`.",
    },
  );
}
