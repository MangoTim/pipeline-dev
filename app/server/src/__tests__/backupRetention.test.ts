// The two backup kinds share a volume but must not share a retention
// pass: the localStorage prune must never delete a PostgreSQL dump (and
// vice versa). These tests exercise both prune functions against a
// temporary directory.
//
// Run with:  cd products/Demo_hku/webpage-react && bun test server/src/__tests__

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root = '';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'hk-backup-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** A localStorage snapshot file, as backups.ts writes it. */
async function writeSnapshot(name: string, keys: Record<string, unknown> = { a: [1, 2, 3] }) {
  await fs.writeFile(
    path.join(root, name),
    JSON.stringify({
      version: 1,
      app: 'hk-engg-intranet',
      createdAt: new Date().toISOString(),
      label: name,
      keys
    }, null, 2),
    'utf8'
  );
}

/** A PostgreSQL dump file, as dbBackup.ts writes it. */
async function writeDump(name: string) {
  await fs.writeFile(
    path.join(root, name),
    JSON.stringify({
      version: 1,
      kind: 'pg-logical-dump',
      createdAt: new Date().toISOString(),
      database: 'engg_intranet',
      counts: { audit_events: 1 },
      tables: {}
    }, null, 2),
    'utf8'
  );
}

describe('backup retention isolation', () => {
  test('the localStorage prune keeps PostgreSQL dumps', async () => {
    // Import after the temp dir is known — the modules read BACKUP_DIR at
    // import time, so they are imported lazily inside each test.
    process.env.BACKUP_DIR = root;
    const { pruneOldBackups } = await import('../backups.ts?case=keep-dumps');

    await writeSnapshot('snap-1.json');
    await writeSnapshot('snap-2.json');
    await writeSnapshot('snap-3.json');
    await writeDump('dump-1.json');

    const pruned = await pruneOldBackups(2);
    expect(pruned).toBe(1);

    const left = (await fs.readdir(root)).sort();
    expect(left).toEqual(['dump-1.json', 'snap-2.json', 'snap-3.json']);
  });

  test('the dump prune keeps localStorage snapshots', async () => {
    process.env.BACKUP_DIR = root;
    const { pruneOldDbBackups } = await import('../dbBackup.ts?case=keep-snaps');

    const dbDir = path.join(root, 'db');
    await fs.mkdir(dbDir, { recursive: true });
    await writeSnapshot('snap-1.json');

    // The dump prune only looks inside <root>/db.
    const pruned = await pruneOldDbBackups(2);
    expect(pruned).toBe(0);
    expect(await fs.readdir(root)).toEqual(['db', 'snap-1.json']);
  });

  test('the dump prune keeps only the newest dumps', async () => {
    process.env.BACKUP_DIR = root;
    const { pruneOldDbBackups } = await import('../dbBackup.ts?case=prune-dumps');

    const dbDir = path.join(root, 'db');
    await fs.mkdir(dbDir, { recursive: true });
    for (const name of ['d1.json', 'd2.json', 'd3.json', 'd4.json']) {
      await fs.writeFile(
        path.join(dbDir, name),
        JSON.stringify({ version: 1, kind: 'pg-logical-dump', createdAt: new Date().toISOString(), counts: {}, tables: {} }),
        'utf8'
      );
      // Distinct mtimes so the ordering is deterministic.
      const now = Date.now();
      await fs.utimes(path.join(dbDir, name), now / 1000 + 1, now / 1000 + 1);
      await new Promise(r => setTimeout(r, 5));
    }

    const pruned = await pruneOldDbBackups(2);
    expect(pruned).toBe(2);
    expect((await fs.readdir(dbDir)).sort()).toEqual(['d3.json', 'd4.json']);
  });
});
