import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Decoded { make: string; model: string; year: number; bodyClass: string | null; fuel: string | null; cylinders: string | null; doors: string | null; drive: string | null }

const recorded = JSON.parse(readFileSync(join(process.cwd(), 'service', 'fixtures', 'vin-decodes.json'), 'utf8')) as Record<string, Decoded>;
const cache = new Map<string, { at: number; value: Decoded | null; recorded: boolean }>();
const DAY = 24 * 60 * 60 * 1000;

const title = (s: string) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * Decodes a VIN with NHTSA's free vPIC service, and keeps the answer for a day. When the service cannot
 * be reached (a VPN, no network), or tests ask for it, a recorded real answer is used, and says so.
 */
export async function decodeVin(vin: string, options: { offline?: boolean } = {}): Promise<{ value: Decoded | null; recorded: boolean }> {
  // Only a well-formed VIN is looked up: anything else would be an outside call, and a cache entry, for nothing.
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return { value: null, recorded: false };
  const hit = cache.get(vin);
  if (hit && Date.now() - hit.at < DAY) return hit;
  let value: Decoded | null = null;
  let isRecorded = false;
  if (!options.offline && process.env.NHTSA_OFFLINE !== '1') {
    try {
      const response = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${encodeURIComponent(vin)}?format=json`, { signal: AbortSignal.timeout(3500) });
      if (response.ok) {
        const row = ((await response.json()) as { Results: Record<string, string>[] }).Results[0];
        // Error code 0 means a clean decode; anything else may still carry make and model.
        if (row?.Make) value = { make: title(row.Make), model: row.Model ?? '', year: Number(row.ModelYear) || 0, bodyClass: row.BodyClass || null, fuel: row.FuelTypePrimary || null, cylinders: row.EngineCylinders || null, doors: row.Doors || null, drive: row.DriveType || null };
      }
    } catch { /* fall through to the recorded answer */ }
  }
  if (!value && recorded[vin]) {
    const r = recorded[vin]!;
    value = { ...r, make: title(r.make) };
    isRecorded = true;
  }
  const entry = { at: Date.now(), value, recorded: isRecorded };
  cache.set(vin, entry);
  // The cache is bounded: the oldest answers go first.
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return entry;
}
