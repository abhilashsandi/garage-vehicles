export interface Vehicle {
  id: string; tenant: string; vin: string; name: string; make: string; model: string; year: number;
  status: 'active' | 'in_service' | 'retired'; odometer: number; driverId: string | null; version: number; costPerMile: number;
}
export interface Driver { id: string; tenant: string; name: string; licenseNumber: string; sub: string | null; vehicleId: string | null }

const v = (id: string, tenant: string, vin: string, make: string, model: string, year: number, status: Vehicle['status'], odometer: number, driverId: string | null, costPerMile: number): Vehicle => ({
  id, tenant, vin, name: `${year} ${make} ${model}`, make, model, year, status, odometer, driverId, version: 1, costPerMile,
});

/** Made-up vehicles and drivers, apart by business. Real VINs are used so the decoder has answers. */
export function seed() {
  const vehicles: Vehicle[] = [
    v('v1', 'northside', '1FTFW1ET5DFC10312', 'Ford', 'F-150', 2013, 'active', 98210, 'd1', 0.62),
    v('v2', 'northside', '5YJSA1E26HF000337', 'Tesla', 'Model S', 2017, 'in_service', 64500, 'd2', 0.31),
    v('v3', 'northside', '1HGCM82633A004352', 'Honda', 'Accord', 2003, 'active', 181400, null, 0.44),
    v('v4', 'harbor', '1FTFW1ET5DFC10312'.replace('DFC10312', 'DFC10399'), 'Ford', 'Transit', 2022, 'active', 22100, 'd3', 0.55),
    v('v5', 'harbor', '5YJSA1E26HF000338', 'Tesla', 'Model 3', 2021, 'active', 40300, null, 0.29),
  ];
  const drivers: Driver[] = [
    { id: 'd1', tenant: 'northside', name: 'Lee Carter', licenseNumber: 'TX-48210937', sub: 'lee', vehicleId: 'v1' },
    { id: 'd2', tenant: 'northside', name: 'Robin Park', licenseNumber: 'TX-77120456', sub: null, vehicleId: 'v2' },
    { id: 'd4', tenant: 'northside', name: 'Sam Ortiz', licenseNumber: 'TX-60418835', sub: null, vehicleId: null },
    { id: 'd3', tenant: 'harbor', name: 'Noor Haddad', licenseNumber: 'TX-31550278', sub: null, vehicleId: 'v4' },
  ];
  return { vehicles, drivers };
}
