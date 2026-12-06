import '@/lib/mongoDns';
import { MongoClient, Db } from 'mongodb';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'krissmaagiic';

if (!uri) {
  throw new Error('Missing MONGODB_URI environment variable');
}

declare global {
  var _mongoClientPromise: Promise<MongoClient> | undefined;
}

// Don't cache a rejected connection promise — if the first connect fails
// (e.g. transient SRV/DNS ECONNREFUSED), clear it so the next call retries
// instead of re-throwing the same poisoned promise forever.
function connect(): Promise<MongoClient> {
  // Small pool: on Vercel every warm lambda keeps its own pool, and Atlas
  // caps total connections (500 on M0/Flex). Default pool size is 100.
  const p = new MongoClient(uri!, { maxPoolSize: 5, maxIdleTimeMS: 60_000 }).connect();
  p.catch(() => {
    if (global._mongoClientPromise === p) global._mongoClientPromise = undefined;
  });
  return p;
}

// Cache on globalThis in ALL environments (not just dev) so every route in a
// warm lambda shares one client instead of each opening its own pool.
function getClientPromise(): Promise<MongoClient> {
  return (global._mongoClientPromise ??= connect());
}

export async function getDb(): Promise<Db> {
  const client = await getClientPromise();
  return client.db(dbName);
}

const clientPromise = getClientPromise();
export default clientPromise;
