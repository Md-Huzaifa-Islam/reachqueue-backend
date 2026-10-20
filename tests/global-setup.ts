import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { PrismaClient } from '@prisma/client';

import { TEST_DATABASE_URL } from './test-env.js';

/** Recreates the dedicated test database, then applies the migrations once per run. */
export default async function setup() {
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!name.endsWith('_test')) throw new Error(`Refusing to recreate non-test database "${name}"`);
  const admin = new PrismaClient({
    datasourceUrl: Object.assign(new URL(url), { pathname: '/postgres' }).toString(),
  });
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  await admin.$disconnect();
  execFileSync(
    path.resolve(import.meta.dirname, '../node_modules/.bin/prisma'),
    ['migrate', 'deploy'],
    {
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
      stdio: 'pipe',
    },
  );
}
