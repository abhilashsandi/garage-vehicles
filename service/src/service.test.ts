import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { checkAnswer, compareRoutes, type OpenApi } from '@garage/subgraph-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// These tests use their own table in the team's own database and never call an outside service.
// Start the database first: docker compose up -d vehicles-db (or let CI start it).
process.env.NODE_ENV = 'test';
process.env.NHTSA_OFFLINE = '1';
process.env.DYNAMO_TABLE = `garage_vehicles_test_${Date.now()}`;
process.env.DYNAMO_ENDPOINT ??= 'http://127.0.0.1:5520';

const SECRET = process.env.INTERNAL_SECRET ?? 'local-internal-secret';
let base = '';
let server: Server;

const call = (path: string, init: { method?: string; body?: unknown; tenant?: string | null; sub?: string; key?: string; secret?: string | null } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(init.secret !== null && { 'x-garage-internal': init.secret ?? SECRET }),
      ...(init.tenant !== null && { 'x-garage-tenant': init.tenant ?? 'northside' }),
      ...(init.sub && { 'x-garage-sub': init.sub }),
      ...(init.key && { 'idempotency-key': init.key }),
    },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });

// Real VINs whose decoded answers are recorded in service/fixtures, so no outside call is needed.
const FORD = '1FTFW1ET5DFC10312';
const TESLA = '5YJSA1E26HF000337';
const HONDA = '1HGCM82633A004352';

beforeAll(async () => {
  const { migrate } = await import('./db.js');
  const { app } = await import('./server.js');
  await migrate();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => void server?.close());

describe('who may call', () => {
  it('refuses a call that does not carry the internal secret, or does not say which business', async () => {
    expect((await call('/vehicles', { secret: null })).status).toBe(401);
    expect((await call('/vehicles', { secret: 'wrong' })).status).toBe(401);
    expect((await call('/vehicles', { tenant: null })).status).toBe(401);
  });
});

describe('a business sees its own vehicles only', () => {
  it('lists the starting data of one business and none of another', async () => {
    const mine = (await (await call('/vehicles?first=50')).json()) as { rows: { tenant: string }[] };
    expect(mine.rows.length).toBeGreaterThan(0);
    expect(mine.rows.every((v) => v.tenant === 'northside')).toBe(true);
    const theirs = (await (await call('/vehicles?first=50', { tenant: 'harbor' })).json()) as { rows: { tenant: string }[] };
    expect(theirs.rows.every((v) => v.tenant === 'harbor')).toBe(true);
  });

  it("does not hand over another business's vehicle by id", async () => {
    const own = (await (await call('/vehicles/v1')).json()) as { vehicle: { id: string } | null };
    expect(own.vehicle?.id).toBe('v1');
    const other = (await (await call('/vehicles/v1', { tenant: 'harbor' })).json()) as { vehicle: unknown };
    expect(other.vehicle).toBeNull();
  });

  it("finds a driver's own vehicle from who they are", async () => {
    const lee = (await (await call('/vehicles/mine', { sub: 'lee' })).json()) as { vehicle: { id: string } | null };
    expect(lee.vehicle?.id).toBe('v1');
    const nobody = (await (await call('/vehicles/mine', { sub: 'nobody' })).json()) as { vehicle: unknown };
    expect(nobody.vehicle).toBeNull();
  });
});

describe('adding a vehicle', () => {
  it('adds one from a VIN, and refuses the same VIN a second time', async () => {
    const first = await call('/vehicles', { method: 'POST', body: { vin: FORD, name: 'Test truck' }, tenant: 'harbor' });
    expect(first.status).toBe(201);
    const again = await call('/vehicles', { method: 'POST', body: { vin: FORD }, tenant: 'harbor' });
    expect(again.status).toBe(422);
    expect(JSON.stringify(await again.json())).toContain('already added');
  });

  it('lets only one of two people adding the same VIN at once win', async () => {
    const results = await Promise.all([1, 2].map(() => call('/vehicles', { method: 'POST', body: { vin: TESLA }, tenant: 'race-test' })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
  });

  it('refuses a VIN that cannot be one, without asking anyone', async () => {
    const response = await call('/vehicles', { method: 'POST', body: { vin: 'NOT-A-VIN' } });
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain('17 letters and numbers');
  });

  it('answers the same for a repeated press with the same key, and creates one vehicle', async () => {
    const key = `key-${Date.now()}`;
    const one = await call('/vehicles', { method: 'POST', body: { vin: HONDA }, key, tenant: 'harbor' });
    const two = await call('/vehicles', { method: 'POST', body: { vin: HONDA }, key, tenant: 'harbor' });
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(((await one.json()) as { vehicle: { id: string } }).vehicle.id).toBe(((await two.json()) as { vehicle: { id: string } }).vehicle.id);
  });

  it('remembers only what worked: a refused press can be sent again, corrected, with the same key', async () => {
    const key = `key-retry-${Date.now()}`;
    const refused = await call('/vehicles', { method: 'POST', body: { vin: 'not a vin' }, key, tenant: 'retry-test' });
    expect(refused.status).toBe(422);
    const corrected = await call('/vehicles', { method: 'POST', body: { vin: FORD }, key, tenant: 'retry-test' });
    expect(corrected.status).toBe(201);
  });
});

describe('retiring a vehicle', () => {
  it('retires from the version the person saw, and a second person from the same version is told it changed', async () => {
    const added = await call('/vehicles', { method: 'POST', body: { vin: FORD, name: 'To retire' }, tenant: 'retire-test' });
    const { vehicle } = (await added.json()) as { vehicle: { id: string; version: number } };
    const first = await call(`/vehicles/${vehicle.id}/retire`, { method: 'POST', body: { expectedVersion: vehicle.version }, tenant: 'retire-test' });
    expect(first.status).toBe(200);
    const second = await call(`/vehicles/${vehicle.id}/retire`, { method: 'POST', body: { expectedVersion: vehicle.version }, tenant: 'retire-test' });
    expect(second.status).toBe(422);
    expect(JSON.stringify(await second.json())).toContain('Someone changed this');
  });
});

describe('giving a vehicle a driver', () => {
  const assign = (id: string, body: unknown, tenant = 'northside') => call(`/vehicles/${id}/assign`, { method: 'POST', body, tenant });
  const vehicle = async (id: string, tenant = 'northside') => ((await (await call(`/vehicles/${id}`, { tenant })).json()) as { vehicle: { driverId: string | null; version: number } }).vehicle;
  const driver = async (id: string, tenant = 'northside') => ((await (await call(`/drivers/${id}`, { tenant })).json()) as { driver: { vehicleId: string | null } }).driver;

  it('puts a free driver in a vehicle, and both records say so', async () => {
    const before = await vehicle('v3');
    const out = await assign('v3', { driverId: 'd4', expectedVersion: before.version });
    expect(out.status).toBe(200);
    expect((await vehicle('v3')).driverId).toBe('d4');
    expect((await vehicle('v3')).version).toBe(before.version + 1);
    expect((await driver('d4')).vehicleId).toBe('v3');
  });

  it('refuses a driver who already has a vehicle, and says whose', async () => {
    const out = await assign('v3', { driverId: 'd1' });
    expect(out.status).toBe(422);
    expect(JSON.stringify(await out.json())).toContain('Lee Carter already has a vehicle');
    expect((await vehicle('v3')).driverId).toBe('d4');
  });

  it('is told "changed" when the version it started from is old', async () => {
    const out = await assign('v3', { driverId: 'd4', expectedVersion: 1 });
    expect(out.status).toBe(422);
    expect(JSON.stringify(await out.json())).toContain('Someone changed this');
  });

  it("does not find another business's driver, or another business's vehicle", async () => {
    const wrongDriver = await assign('v4', { driverId: 'd4' }, 'harbor');
    expect(JSON.stringify(await wrongDriver.json())).toContain('could not find that driver');
    expect((await assign('v3', { driverId: 'd3' }, 'harbor')).status).toBe(404);
  });

  it('takes the driver out, and the driver is free again', async () => {
    const out = await assign('v3', { driverId: null, expectedVersion: (await vehicle('v3')).version });
    expect(out.status).toBe(200);
    expect((await vehicle('v3')).driverId).toBeNull();
    expect((await driver('d4')).vehicleId).toBeNull();
  });

  it('moves a driver from one vehicle to another in one step when the first is let go first', async () => {
    await assign('v2', { driverId: null });
    expect((await assign('v3', { driverId: 'd2' })).status).toBe(200);
    expect((await driver('d2')).vehicleId).toBe('v3');
    expect((await vehicle('v2')).driverId).toBeNull();
  });
});

describe('looking a VIN up', () => {
  it('uses the recorded answer when the outside service is switched off, and says so', async () => {
    const response = await call(`/vin/${FORD}`);
    const body = (await response.json()) as { decoded: { make: string } | null; recorded: boolean };
    expect(body.decoded?.make.toUpperCase()).toBe('FORD');
    expect(body.recorded).toBe(true);
  });
});

describe('the contract in contracts/vehicles.openapi.json', () => {
  const contract = JSON.parse(readFileSync('contracts/vehicles.openapi.json', 'utf8')) as OpenApi;

  it('lists exactly the routes the service has', async () => {
    const { app } = await import('./server.js');
    expect(compareRoutes(app, contract)).toEqual([]);
  });

  it('describes every answer the service gives, field by field', async () => {
    const added = (await (await call('/vehicles', { method: 'POST', body: { vin: FORD }, tenant: 'contract-test' })).json()) as { vehicle: { id: string; version: number } };
    const id = added.vehicle.id;
    const cases: [string, string, string, number, Parameters<typeof call>[1]?][] = [
      ['GET', '/health', '/health', 200],
      ['GET', '/vehicles?first=5', '/vehicles', 200],
      ['GET', '/vehicles/v1', '/vehicles/{id}', 200],
      ['GET', '/vehicles/nope', '/vehicles/{id}', 200],
      ['GET', '/vehicles/mine', '/vehicles/mine', 200, { sub: 'lee' }],
      ['GET', '/drivers?first=5', '/drivers', 200],
      ['GET', '/drivers/d1', '/drivers/{id}', 200],
      ['GET', `/vin/${FORD}`, '/vin/{vin}', 200],
      ['POST', '/vehicles', '/vehicles', 422, { method: 'POST', body: { vin: 'nope' } }],
      ['POST', `/vehicles/${id}/assign`, '/vehicles/{id}/assign', 422, { method: 'POST', body: { driverId: 'nobody' }, tenant: 'contract-test' }],
      ['POST', '/vehicles/none/assign', '/vehicles/{id}/assign', 404, { method: 'POST', body: {} }],
      ['POST', `/vehicles/${id}/retire`, '/vehicles/{id}/retire', 422, { method: 'POST', body: { expectedVersion: 99 }, tenant: 'contract-test' }],
      ['POST', `/vehicles/${id}/retire`, '/vehicles/{id}/retire', 200, { method: 'POST', body: { expectedVersion: added.vehicle.version }, tenant: 'contract-test' }],
    ];
    const wrong: string[] = [];
    for (const [method, url, template, status, init] of cases) {
      const response = await call(url, { method, ...init } as never);
      expect(response.status, `${method} ${url}`).toBe(status);
      wrong.push(...checkAnswer(contract, method, template, status, await response.json()));
    }
    expect(wrong).toEqual([]);
  });
});

