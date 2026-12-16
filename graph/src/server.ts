import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'graphql';
import { callBackend, forbid, has, requirePermission, startSubgraph, type BaseContext } from '@garage/subgraph-kit';

const service = process.env.VEHICLES_SERVICE_URL ?? 'http://vehicles-service:5510';
const secret = process.env.INTERNAL_SECRET ?? 'local-internal-secret';
const typeDefs = parse(readFileSync(join(process.cwd(), 'graph', 'schema.graphql'), 'utf8'));

interface Ctx extends BaseContext {
  call<T>(path: string, init?: { method?: string; body?: unknown; key?: string }): Promise<T>;
}
type Raw = { id: string; version: number; name: string; vin: string; make: string; model: string; year: number; status: string; odometer: number; driverId: string | null; costPerMile: number };

const extend = (base: BaseContext): Omit<Ctx, keyof BaseContext> => ({
  async call<T>(path: string, init: { method?: string; body?: unknown; key?: string } = {}) {
    const answer = await callBackend<T>(`${service}${path}`, {
      ...init, tenant: base.principal.tenant, trace: base.traceparent,
      headers: { 'x-garage-internal': secret, 'x-garage-sub': base.principal.sub, ...(init.key && { 'idempotency-key': init.key }) },
    });
    if (!answer.ok) {
      if (answer.status === 422 && answer.problems) return { problems: answer.problems } as T;
      throw new Error(answer.message);
    }
    return answer.data;
  },
});

const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

const asVehicle = (raw: Raw | null | undefined) => raw ?? null;

/** A driver sees their own vehicle only. Whoever may read drivers is a manager, and sees the business's vehicles. */
const ownOnly = (ctx: Ctx) => !has(ctx, 'drivers:read');
const mine = async (ctx: Ctx) => asVehicle((await ctx.call<{ vehicle: Raw | null }>('/vehicles/mine')).vehicle);
/** One vehicle, if this person may see it. */
const visible = async (ctx: Ctx, id: string) => {
  if (ownOnly(ctx)) {
    const own = await mine(ctx);
    return own && own.id === id ? own : null;
  }
  return asVehicle((await ctx.call<{ vehicle: Raw | null }>(`/vehicles/${encodeURIComponent(id)}`)).vehicle);
};

await startSubgraph<Ctx>({
  name: 'vehicles-graph',
  // The token the gateway makes for this subgraph; the name it is registered under.
  audience: 'garage:vehicles',
  port: Number(process.env.PORT ?? 5500),
  typeDefs,
  extend,
  ready: async () => (await fetch(`${service}/health`)).ok,
  resolvers: {
    Query: {
      vehicles: async (_: unknown, a: { search?: string; status?: string; first: number; after?: string }, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:read');
        if (ownOnly(ctx)) {
          const own = await mine(ctx);
          // The same filters apply to the one vehicle a driver has.
          const wanted = (a.search ?? '').trim().toLowerCase();
          const fits = own && (!a.status || own.status === a.status) && (!wanted || `${own.name} ${own.vin} ${own.make} ${own.model}`.toLowerCase().includes(wanted));
          return { rows: fits ? [own] : [], next: null };
        }
        return ctx.call(`/vehicles${qs({ search: a.search, status: a.status, first: Math.min(a.first, 50), after: a.after })}`);
      },
      vehicle: async (_: unknown, a: { id: string }, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:read');
        return visible(ctx, a.id);
      },
      myVehicle: async (_: unknown, __: unknown, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:read');
        return asVehicle((await ctx.call<{ vehicle: Raw | null }>('/vehicles/mine')).vehicle);
      },
      decodeVin: async (_: unknown, a: { vin: string }, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:write');
        const { decoded, recorded } = await ctx.call<{ decoded: { make: string; model: string; year: number; bodyClass: string | null; fuel: string | null } | null; recorded: boolean }>(`/vin/${encodeURIComponent(a.vin.trim())}`);
        return decoded ? { ...decoded, recorded } : null;
      },
      drivers: async (_: unknown, a: { first: number; after?: string }, ctx: Ctx) => {
        requirePermission(ctx, 'drivers:read');
        return ctx.call(`/drivers${qs({ first: Math.min(a.first, 50), after: a.after })}`);
      },
      driver: async (_: unknown, a: { id: string }, ctx: Ctx) => {
        requirePermission(ctx, 'drivers:read');
        return (await ctx.call<{ driver: unknown }>(`/drivers/${encodeURIComponent(a.id)}`)).driver;
      },
    },
    Mutation: {
      addVehicle: async (_: unknown, a: { input: { vin: string; name?: string; odometer?: number } }, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:write');
        const out = await ctx.call<{ vehicle?: Raw; problems?: { field: string; message: string }[] }>('/vehicles', { method: 'POST', body: a.input, key: ctx.idempotencyKey });
        return { vehicle: out.vehicle ?? null, problems: out.problems ?? [] };
      },
      assignDriver: async (_: unknown, a: { input: { vehicleId: string; driverId?: string | null; expectedVersion?: number } }, ctx: Ctx) => {
        // Moving a driver is a manager's job: it changes a vehicle and reads the business's drivers.
        requirePermission(ctx, 'vehicles:write');
        requirePermission(ctx, 'drivers:read');
        const out = await ctx.call<{ vehicle?: Raw; problems?: { field: string; message: string }[] }>(`/vehicles/${encodeURIComponent(a.input.vehicleId)}/assign`, { method: 'POST', body: { driverId: a.input.driverId ?? null, expectedVersion: a.input.expectedVersion } });
        return { vehicle: out.vehicle ?? null, problems: out.problems ?? [] };
      },
      releaseDriver: async (_: unknown, a: { input: { id: string; expectedVersion?: number } }, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:write');
        requirePermission(ctx, 'drivers:read');
        const out = await ctx.call<{ vehicle?: Raw; problems?: { field: string; message: string }[] }>(`/vehicles/${encodeURIComponent(a.input.id)}/assign`, { method: 'POST', body: { driverId: null, expectedVersion: a.input.expectedVersion } });
        return { vehicle: out.vehicle ?? null, problems: out.problems ?? [] };
      },
      retireVehicle: async (_: unknown, a: { input: { id: string; expectedVersion?: number } }, ctx: Ctx) => {
        requirePermission(ctx, 'vehicles:write');
        const out = await ctx.call<{ vehicle?: Raw; problems?: { field: string; message: string }[] }>(`/vehicles/${encodeURIComponent(a.input.id)}/retire`, { method: 'POST', body: { expectedVersion: a.input.expectedVersion } });
        return { vehicle: out.vehicle ?? null, problems: out.problems ?? [] };
      },
    },
    Vehicle: {
      __resolveReference: async (ref: { id: string }, ctx: Ctx) => (requirePermission(ctx, 'vehicles:read'), visible(ctx, ref.id)),
      // Only managers see costs; everyone else gets an empty field, not an error.
      costPerMile: (v: Raw, _: unknown, ctx: Ctx) => (has(ctx, 'drivers:license') ? v.costPerMile : null),
      specs: async (v: Raw, _: unknown, ctx: Ctx) => {
        const { decoded, recorded } = await ctx.call<{ decoded: Record<string, string | null> | null; recorded: boolean }>(`/vin/${encodeURIComponent(v.vin)}`);
        return decoded ? { ...decoded, recorded } : null;
      },
      driver: async (v: Raw, _: unknown, ctx: Ctx) => {
        if (!v.driverId || !has(ctx, 'drivers:read')) return null;
        return (await ctx.call<{ driver: unknown }>(`/drivers/${encodeURIComponent(v.driverId)}`)).driver;
      },
    },
    Driver: {
      __resolveReference: async (ref: { id: string }, ctx: Ctx) => (requirePermission(ctx, 'drivers:read'), (await ctx.call<{ driver: unknown }>(`/drivers/${encodeURIComponent(ref.id)}`)).driver),
      licenseNumber: (d: { licenseNumber: string }, _: unknown, ctx: Ctx) => (has(ctx, 'drivers:license') ? d.licenseNumber : null),
      vehicle: async (d: { vehicleId: string | null }, _: unknown, ctx: Ctx) => (d.vehicleId && has(ctx, 'vehicles:read') ? asVehicle((await ctx.call<{ vehicle: Raw | null }>(`/vehicles/${d.vehicleId}`)).vehicle) : null),
    },
  },
});
void forbid;
