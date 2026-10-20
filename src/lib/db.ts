import { PrismaClient } from '@prisma/client';

let client: PrismaClient | undefined;

export function db(): PrismaClient {
  client ??= new PrismaClient();
  return client;
}

export async function closeDb(): Promise<void> {
  const c = client;
  client = undefined;
  await c?.$disconnect();
}

export type Db = PrismaClient;
/** Prisma interactive-transaction client. */
export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];
