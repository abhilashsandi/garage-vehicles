import { tracingMiddleware } from '@garage/subgraph-kit';
import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import type { Vehicle } from './data.js';
import { addVehicle, assignDriver, claimKey, finishKey, getDriver, getVehicle, listDrivers, listVehicles, migrate, releaseKey, retireVehicle, vehicleOfSub, vinExists } from './db.js';
import { decodeVin } from './nhtsa.js';

const port = Number(process.env.PORT ?? 5510);
const secret = process.env.INTERNAL_SECRET ?? 'local-internal-secret';

export const app = express();
app.disable('x-powered-by');
app.use(tracingMiddleware('vehicles-service', { log: true }));
app.use(express.json({ limit: '100kb' }));
app.get('/health', (_req, res) => void res.json({ ok: true, service: 'vehicles-service' }));

// Only the team's subgraph calls this service, and it says which business it is calling for.
app.use((req, res, next) => {
  if (req.header('x-garage-internal') !== secret || !req.header('x-garage-tenant')) return void res.status(401).json({ message: 'Not allowed.' });
  next();
});
const tenant = (req: express.Request) => req.header('x-garage-tenant')!;
const sub = (req: express.Request) => req.header('x-garage-sub') ?? '';
/** Passes a failed query on to the error handler instead of leaving the request hanging. */
const wrap = (fn: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler => (req, res, next) => void fn(req, res).catch(next);

app.get('/vehicles', wrap(async (req, res) => {
  const first = Math.max(1, Math.min(Number(req.query.first ?? 20) || 20, 50));
  const after = Math.max(0, Number(req.query.after ?? 0) || 0);
  res.json(await listVehicles(tenant(req), { search: String(req.query.search ?? '').toLowerCase(), status: String(req.query.status ?? ''), first, after }));
}));
app.get('/vehicles/mine', wrap(async (req, res) => res.json({ vehicle: await vehicleOfSub(tenant(req), sub(req)) })));
app.get('/vehicles/:id', wrap(async (req, res) => res.json({ vehicle: await getVehicle(tenant(req), String(req.params.id)) })));
app.get('/vin/:vin', async (req, res) => {
  const { value, recorded } = await decodeVin(req.params.vin.toUpperCase());
  res.json({ decoded: value, recorded });
});

/** The same key twice runs once; the same key with other values is refused. A refused request is not remembered. */
const once = async (req: express.Request, res: express.Response, run: () => Promise<{ status: number; body: unknown }>) => {
  const key = req.header('idempotency-key');
  const hash = createHash('sha256').update(JSON.stringify(req.body ?? {})).digest('hex');
  if (key) {
    const claim = await claimKey(tenant(req), req.path, key, hash);
    if (claim === 'different') return void res.status(409).json({ message: 'That key was used with different values.' });
    if (claim === 'busy') return void res.status(409).json({ message: 'The first press is still being handled.' });
    if (claim !== 'claimed') return void res.status(claim.status).json(claim.body);
  }
  let out: { status: number; body: unknown };
  try {
    out = await run();
  } catch (error) {
    if (key) await releaseKey(tenant(req), req.path, key);
    throw error;
  }
  // Only what worked is kept. A refusal changed nothing, so the same form may be sent again, corrected, with the same key.
  if (key) await (out.status < 400 ? finishKey(tenant(req), req.path, key, hash, out.status, out.body) : releaseKey(tenant(req), req.path, key));
  res.status(out.status).json(out.body);
};

app.post('/vehicles', wrap(async (req, res) => {
  const { vin = '', name = '', odometer = 0 } = req.body as { vin?: string; name?: string; odometer?: number };
  const problems: { field: string; message: string }[] = [];
  const clean = String(vin).trim().toUpperCase();
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(clean)) problems.push({ field: 'vin', message: 'A VIN is 17 letters and numbers, without I, O or Q.' });
  else if (await vinExists(tenant(req), clean)) problems.push({ field: 'vin', message: 'This VIN is already added.' });
  if (Number(odometer) < 0 || !Number.isFinite(Number(odometer))) problems.push({ field: 'odometer', message: 'The odometer must be a number, zero or more.' });
  const decoded = problems.length === 0 ? (await decodeVin(clean)).value : null;
  if (problems.length === 0 && !decoded) problems.push({ field: 'vin', message: 'We could not find this VIN. Check it and try again.' });
  await once(req, res, async () => {
    if (problems.length > 0) return { status: 422, body: { problems } };
    const d = decoded!;
    const vehicle: Vehicle = { id: `v${randomUUID().slice(0, 6)}`, tenant: tenant(req), vin: clean, name: String(name).trim() || `${d.year} ${d.make} ${d.model}`, make: d.make, model: d.model, year: d.year, status: 'active', odometer: Math.round(Number(odometer)) || 0, driverId: null, version: 1, costPerMile: 0.5 };
    // Two people adding the same VIN at once: the database's own condition decides.
    if ((await addVehicle(vehicle)) === 'duplicate') return { status: 422, body: { problems: [{ field: 'vin', message: 'This VIN is already added.' }] } };
    return { status: 201, body: { vehicle } };
  });
}));
app.post('/vehicles/:id/retire', wrap(async (req, res) => {
  const expected = req.body?.expectedVersion;
  const out = await retireVehicle(tenant(req), String(req.params.id), expected === undefined ? undefined : Number(expected));
  if (out === 'notfound') return void res.status(404).json({ message: 'No such vehicle.' });
  if (out === 'conflict') return void res.status(422).json({ problems: [{ field: '_', message: 'Someone changed this. Load it again.' }] });
  res.json({ vehicle: out });
}));

/** Puts a driver in a vehicle, or takes the driver out (no driverId). */
app.post('/vehicles/:id/assign', wrap(async (req, res) => {
  const driverId = req.body?.driverId === undefined || req.body?.driverId === null || req.body?.driverId === '' ? null : String(req.body.driverId);
  const expected = req.body?.expectedVersion === undefined || req.body?.expectedVersion === null ? undefined : Number(req.body.expectedVersion);
  if (driverId !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(driverId)) return void res.status(422).json({ problems: [{ field: 'driverId', message: 'Choose a driver from the list.' }] });
  const out = await assignDriver(tenant(req), String(req.params.id), driverId, expected);
  if (out === 'notfound') return void res.status(404).json({ message: 'No such vehicle.' });
  if (out === 'retired') return void res.status(422).json({ problems: [{ field: '_', message: 'A retired vehicle cannot have a driver.' }] });
  if (out === 'nodriver') return void res.status(422).json({ problems: [{ field: 'driverId', message: 'We could not find that driver.' }] });
  if (out === 'conflict') return void res.status(422).json({ problems: [{ field: '_', message: 'Someone changed this. Load it again.' }] });
  if ('busy' in out) return void res.status(422).json({ problems: [{ field: 'driverId', message: `${out.busy} already has a vehicle. Take them out of it first.` }] });
  res.json({ vehicle: out });
}));

app.get('/drivers', wrap(async (req, res) => {
  const first = Math.max(1, Math.min(Number(req.query.first ?? 20) || 20, 50));
  const after = Math.max(0, Number(req.query.after ?? 0) || 0);
  res.json(await listDrivers(tenant(req), first, after));
}));
app.get('/drivers/:id', wrap(async (req, res) => res.json({ driver: await getDriver(tenant(req), String(req.params.id)) })));

// A failed query answers 500 with no details; the log has them.
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(JSON.stringify({ level: 'error', service: 'vehicles-service', message: error instanceof Error ? error.message : String(error) }));
  res.status(500).json({ message: 'Something went wrong.' });
});

if (process.env.NODE_ENV !== 'test') {
  await migrate();
  app.listen(port, '0.0.0.0', () => console.log(JSON.stringify({ level: 'info', service: 'vehicles-service', message: 'listening', port })));
}
