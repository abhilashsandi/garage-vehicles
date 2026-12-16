import { ConditionalCheckFailedException, CreateTableCommand, DescribeTableCommand, DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { seed, type Driver, type Vehicle } from './data.js';

/**
 * This team's own DynamoDB (its own container, on the team's private network). One table, as the registry does it:
 *   T#<business> / V#<id>        a vehicle          T#<business> / D#<id>      a driver
 *   T#<business> / VIN#<vin>     a lock so a business cannot add one VIN twice
 *   T#<business>#KEY#<path> / <key>   what a finished request answered, for idempotency
 * A business's data is one partition, so a list is one Query and never reads another business's items.
 */
const TABLE = process.env.DYNAMO_TABLE ?? 'garage_vehicles';
const raw = new DynamoDBClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  ...(process.env.DYNAMO_ENDPOINT && { endpoint: process.env.DYNAMO_ENDPOINT, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } }),
});
export const db = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });

const pk = (tenant: string) => `T#${tenant}`;

/** Makes the table, and puts in the made-up starting data when it is new. Safe to run on every start. */
export async function migrate(): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await raw.send(new DescribeTableCommand({ TableName: TABLE }));
      break;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'ResourceNotFoundException') {
        await raw.send(new CreateTableCommand({ TableName: TABLE, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] })).catch((e) => { if ((e as { name?: string }).name !== 'ResourceInUseException') throw e; });
        continue;
      }
      if (attempt >= 40) throw error;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const any = await db.send(new ScanCommand({ TableName: TABLE, Limit: 1 }));
  if ((any.Count ?? 0) > 0) return;
  const data = seed();
  for (const v of data.vehicles) await addVehicle(v, Date.now());
  for (const d of data.drivers) await db.send(new PutCommand({ TableName: TABLE, Item: { pk: pk(d.tenant), sk: `D#${d.id}`, ...d } }));
}

const strip = <T>(item: Record<string, unknown>): T => { const { pk: _pk, sk: _sk, seq: _seq, ...rest } = item; return rest as T; };

async function all(tenant: string, prefix: string) {
  const out: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const r = await db.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ExpressionAttributeValues: { ':p': pk(tenant), ':s': prefix }, ExclusiveStartKey: key, ConsistentRead: true }));
    out.push(...(r.Items ?? []));
    key = r.LastEvaluatedKey;
  } while (key);
  return out;
}

export async function listVehicles(tenant: string, o: { search: string; status: string; first: number; after: number }) {
  const rows = (await all(tenant, 'V#'))
    .sort((a, b) => (a.seq as number) - (b.seq as number))
    .map((i) => strip<Vehicle>(i))
    .filter((v) => (!o.search || `${v.name} ${v.vin}`.toLowerCase().includes(o.search)) && (!o.status || v.status === o.status));
  return { rows: rows.slice(o.after, o.after + o.first), next: o.after + o.first < rows.length ? String(o.after + o.first) : null };
}

export async function getVehicle(tenant: string, id: string): Promise<Vehicle | null> {
  const r = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: pk(tenant), sk: `V#${id}` }, ConsistentRead: true }));
  return r.Item ? strip<Vehicle>(r.Item) : null;
}

export async function vehicleOfSub(tenant: string, sub: string): Promise<Vehicle | null> {
  const driver = (await all(tenant, 'D#')).map((i) => strip<Driver>(i)).find((d) => d.sub === sub);
  return driver?.vehicleId ? getVehicle(tenant, driver.vehicleId) : null;
}

export async function vinExists(tenant: string, vin: string): Promise<boolean> {
  const r = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: pk(tenant), sk: `VIN#${vin}` }, ConsistentRead: true }));
  return Boolean(r.Item);
}

/** Adds the vehicle and its VIN lock together, or neither. 'duplicate' when the business already has the VIN. */
export async function addVehicle(v: Vehicle, seq = Date.now()): Promise<'ok' | 'duplicate'> {
  try {
    await db.send(new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: TABLE, Item: { pk: pk(v.tenant), sk: `VIN#${v.vin}`, vehicleId: v.id }, ConditionExpression: 'attribute_not_exists(pk)' } },
        { Put: { TableName: TABLE, Item: { pk: pk(v.tenant), sk: `V#${v.id}`, seq, ...v }, ConditionExpression: 'attribute_not_exists(pk)' } },
      ],
    }));
    return 'ok';
  } catch (error) {
    if (error instanceof TransactionCanceledException) return 'duplicate';
    throw error;
  }
}

/** The version in the condition makes this safe when two people press the button at once. */
export async function retireVehicle(tenant: string, id: string, expected?: number): Promise<Vehicle | 'notfound' | 'conflict'> {
  if (!(await getVehicle(tenant, id))) return 'notfound';
  try {
    const r = await db.send(new UpdateCommand({
      TableName: TABLE, Key: { pk: pk(tenant), sk: `V#${id}` },
      UpdateExpression: 'SET #s = :retired, version = version + :one',
      ConditionExpression: expected === undefined ? 'attribute_exists(pk)' : 'attribute_exists(pk) AND version = :expected',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':retired': 'retired', ':one': 1, ...(expected !== undefined && { ':expected': expected }) },
      ReturnValues: 'ALL_NEW',
    }));
    return strip<Vehicle>(r.Attributes!);
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return 'conflict';
    throw error;
  }
}

/**
 * Puts a driver in a vehicle, or takes the driver out (`driverId` null). A driver has one vehicle, so the
 * vehicle's record, the driver's record and the old driver's record change together or not at all.
 * `expected` is the version of the vehicle the person was looking at.
 */
export type AssignResult = Vehicle | 'notfound' | 'retired' | 'nodriver' | { busy: string } | 'conflict';
export async function assignDriver(tenant: string, vehicleId: string, driverId: string | null, expected?: number): Promise<AssignResult> {
  const vehicle = await getVehicle(tenant, vehicleId);
  if (!vehicle) return 'notfound';
  if (vehicle.status === 'retired') return 'retired';
  const next = driverId ? await getDriver(tenant, driverId) : null;
  if (driverId && !next) return 'nodriver';
  if (next?.vehicleId && next.vehicleId !== vehicleId) return { busy: next.name };
  const items: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']> = [
    {
      Update: {
        TableName: TABLE, Key: { pk: pk(tenant), sk: `V#${vehicleId}` },
        UpdateExpression: 'SET driverId = :d, version = version + :one',
        ConditionExpression: expected === undefined ? 'attribute_exists(pk) AND #s <> :retired' : 'attribute_exists(pk) AND #s <> :retired AND version = :expected',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':d': driverId, ':one': 1, ':retired': 'retired', ...(expected !== undefined && { ':expected': expected }) },
      },
    },
  ];
  if (vehicle.driverId && vehicle.driverId !== driverId) {
    items.push({
      Update: {
        TableName: TABLE, Key: { pk: pk(tenant), sk: `D#${vehicle.driverId}` },
        UpdateExpression: 'SET vehicleId = :none', ConditionExpression: 'vehicleId = :v',
        ExpressionAttributeValues: { ':none': null, ':v': vehicleId },
      },
    });
  }
  if (driverId && driverId !== vehicle.driverId) {
    items.push({
      Update: {
        TableName: TABLE, Key: { pk: pk(tenant), sk: `D#${driverId}` },
        UpdateExpression: 'SET vehicleId = :v',
        // Free: never had a vehicle, had one taken away (null), or already this one.
        ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(vehicleId) OR vehicleId = :none OR vehicleId = :v)',
        ExpressionAttributeValues: { ':v': vehicleId, ':none': null },
      },
    });
  }
  try {
    await db.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (error) {
    if (error instanceof TransactionCanceledException || error instanceof ConditionalCheckFailedException) return 'conflict';
    throw error;
  }
  return (await getVehicle(tenant, vehicleId))!;
}

export async function listDrivers(tenant: string, first: number, after: number) {
  const rows = (await all(tenant, 'D#')).map((i) => strip<Driver>(i)).sort((a, b) => a.id.localeCompare(b.id));
  return { rows: rows.slice(after, after + first), next: after + first < rows.length ? String(after + first) : null };
}
export async function getDriver(tenant: string, id: string): Promise<Driver | null> {
  const r = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: pk(tenant), sk: `D#${id}` }, ConsistentRead: true }));
  return r.Item ? strip<Driver>(r.Item) : null;
}

// Idempotency: a key is claimed BEFORE the request runs (a conditional write), so two presses at once cannot both run.
// The claim holds the answer once the request has finished. Only what worked is kept; a refusal releases the claim.
export type Claim = 'claimed' | 'busy' | 'different' | { status: number; body: unknown };
export async function claimKey(tenant: string, path: string, key: string, hash: string): Promise<Claim> {
  const Key = { pk: `${pk(tenant)}#KEY#${path}`, sk: key };
  try {
    await db.send(new PutCommand({ TableName: TABLE, Item: { ...Key, hash, state: 'pending', ttl: Math.floor(Date.now() / 1000) + 86_400 }, ConditionExpression: 'attribute_not_exists(pk)' }));
    return 'claimed';
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
  const r = await db.send(new GetCommand({ TableName: TABLE, Key, ConsistentRead: true }));
  if (!r.Item) return 'busy';
  if (r.Item.hash !== hash) return 'different';
  return r.Item.state === 'done' ? { status: r.Item.status as number, body: JSON.parse(r.Item.body as string) } : 'busy';
}
export async function finishKey(tenant: string, path: string, key: string, hash: string, status: number, body: unknown): Promise<void> {
  await db.send(new PutCommand({ TableName: TABLE, Item: { pk: `${pk(tenant)}#KEY#${path}`, sk: key, hash, state: 'done', status, body: JSON.stringify(body), ttl: Math.floor(Date.now() / 1000) + 86_400 } }));
}
export async function releaseKey(tenant: string, path: string, key: string): Promise<void> {
  await db.send(new DeleteCommand({ TableName: TABLE, Key: { pk: `${pk(tenant)}#KEY#${path}`, sk: key } }));
}
