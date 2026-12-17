import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import 'reflect-metadata';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { BunDataSource } from './datasource';
import { DatabaseModule, DATA_SOURCE } from '../database.module';
import type { DatabaseModuleOptions, Repository } from '../interfaces/database.interface';
import { Container } from '@galaxy-stack/orbit-core';
import { sqliteTable, integer as sqliteInteger, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { pgTable, serial, integer as pgInteger, text as pgText } from 'drizzle-orm/pg-core';
import { mysqlTable, int as mysqlInteger, varchar } from 'drizzle-orm/mysql-core';

/**
 * Live integration coverage for the real database drivers.
 *
 * Gating:
 * - PostgreSQL: ORBIT_TEST_PG_URL
 * - MySQL:      ORBIT_TEST_MYSQL_URL
 * - MongoDB:    ORBIT_TEST_MONGO_URL (+ ORBIT_TEST_MONGO_DB, default "orbit_test")
 * - LibSQL:     local file database by default; ORBIT_TEST_LIBSQL_URL overrides it
 *               (optional ORBIT_TEST_LIBSQL_AUTH_TOKEN for remote/Turso).
 *
 * Setting ORBIT_TEST_LIVE_DB=1 enables the local-service defaults for PG/MySQL/Mongo.
 * Every server-backed driver is probed with a short timeout; unreachable services
 * skip cleanly instead of failing the suite. SQLite and LibSQL local-file suites
 * need no server and always run.
 */

const LIVE_GATE = process.env.ORBIT_TEST_LIVE_DB === '1';

const PG_URL = process.env.ORBIT_TEST_PG_URL || (LIVE_GATE ? 'postgres://orbit@127.0.0.1:55432/orbit_test' : undefined);
const MYSQL_URL = process.env.ORBIT_TEST_MYSQL_URL || (LIVE_GATE ? 'mysql://root@127.0.0.1:33306/orbit_test' : undefined);
const MONGO_URL = process.env.ORBIT_TEST_MONGO_URL || (LIVE_GATE ? 'mongodb://127.0.0.1:27017' : undefined);
const MONGO_DB = process.env.ORBIT_TEST_MONGO_DB || 'orbit_test';
const LIBSQL_REMOTE_URL = process.env.ORBIT_TEST_LIBSQL_URL || undefined;
const LIBSQL_AUTH_TOKEN = process.env.ORBIT_TEST_LIBSQL_AUTH_TOKEN || undefined;

const runSuffix = `${Date.now().toString(36)}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const sqlitePath = join(tmpdir(), `orbit-live-sqlite-${runSuffix}.db`);
const sqliteUrl = `file:${sqlitePath}`;
const libsqlLocalPath = join(tmpdir(), `orbit-live-libsql-${runSuffix}.db`);
const libsqlUrl = LIBSQL_REMOTE_URL || `file:${libsqlLocalPath}`;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} probe timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probePostgres(url?: string): Promise<boolean> {
  if (!url) return false;
  let pool: any;
  try {
    const ns: any = await import('pg');
    const pg = ns.default ?? ns;
    pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 1500 });
    await withTimeout(pool.query('SELECT 1'), 2500, 'postgres');
    return true;
  } catch {
    return false;
  } finally {
    if (pool) {
      try { await withTimeout(pool.end(), 1000, 'postgres-end'); } catch {}
    }
  }
}

async function probeMysql(url?: string): Promise<boolean> {
  if (!url) return false;
  let pool: any;
  try {
    const ns: any = await import('mysql2/promise');
    const mysql = typeof ns.createPool === 'function' ? ns : (ns.default ?? ns);
    pool = mysql.createPool({ uri: url, connectTimeout: 1500, connectionLimit: 1 });
    await withTimeout(pool.query('SELECT 1'), 2500, 'mysql');
    return true;
  } catch {
    return false;
  } finally {
    if (pool) {
      try { await withTimeout(pool.end(), 1000, 'mysql-end'); } catch {}
    }
  }
}

async function probeMongo(url?: string): Promise<boolean> {
  if (!url) return false;
  let client: any;
  try {
    const { MongoClient } = await import('mongodb');
    client = new MongoClient(url, { serverSelectionTimeoutMS: 1500 });
    await withTimeout(client.connect(), 2500, 'mongodb');
    await withTimeout(client.db('admin').command({ ping: 1 }), 2500, 'mongodb-ping');
    return true;
  } catch {
    return false;
  } finally {
    if (client) {
      try { await withTimeout(client.close(), 1000, 'mongodb-close'); } catch {}
    }
  }
}

async function probeLibsql(url: string): Promise<boolean> {
  let client: any;
  try {
    const { createClient } = await import('@libsql/client');
    const config: Record<string, any> = { url };
    if (LIBSQL_AUTH_TOKEN) config.authToken = LIBSQL_AUTH_TOKEN;
    client = createClient(config as any);
    await withTimeout(client.execute('SELECT 1'), 2500, 'libsql');
    return true;
  } catch {
    return false;
  } finally {
    try { client?.close(); } catch {}
  }
}

async function removeSqliteFiles(path: string): Promise<void> {
  for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try { await rm(file, { force: true }); } catch {}
  }
}

const pgReady = await probePostgres(PG_URL);
const mysqlReady = await probeMysql(MYSQL_URL);
const mongoReady = await probeMongo(MONGO_URL);
const libsqlReady = LIBSQL_REMOTE_URL ? await probeLibsql(LIBSQL_REMOTE_URL) : true;

interface SqlAdmin {
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

interface SqlDriverSpec {
  title: string;
  type: 'postgres' | 'mysql' | 'sqlite' | 'libsql';
  url: string;
  skip: boolean;
  entityClass: new () => any;
  table: any;
  tableName: string;
  createTableSql: string;
  dropTableSql: string;
  placeholder: (index: number) => string;
  authToken?: string;
  adminFactory: () => Promise<SqlAdmin>;
  verifyClosed: (client: any) => Promise<void> | void;
  readIsolation?: (tx: BunDataSource) => Promise<string>;
  cleanup?: () => Promise<void>;
}

function defineSqlDriverSuite(spec: SqlDriverSpec): void {
  describe.skipIf(spec.skip)(`${spec.title} live driver`, () => {
    let ds: BunDataSource;
    let repo: Repository<any>;
    let admin: SqlAdmin;

    beforeAll(async () => {
      admin = await spec.adminFactory();
      await admin.exec(spec.createTableSql);

      const root = DatabaseModule.forRoot({
        type: spec.type,
        url: spec.url,
        ...(spec.authToken ? { authToken: spec.authToken } : {}),
      } as DatabaseModuleOptions);
      const feature = DatabaseModule.forFeature(
        [spec.entityClass],
        new Map<any, any>([[spec.entityClass, spec.table]]),
      );
      const container = new Container();
      container.registerMany(root.providers as any[]);
      container.registerMany(feature.providers as any[]);
      ds = await container.resolve<BunDataSource>(DATA_SOURCE as any);
      repo = await container.resolve<Repository<any>>(`REPOSITORY_${spec.entityClass.name}`);
    });

    afterAll(async () => {
      try { if (admin) await admin.exec(spec.dropTableSql); } catch {}
      try { if (admin) await admin.close(); } catch {}
      try { if (ds?.isInitialized) await ds.destroy(); } catch {}
      try { if (spec.cleanup) await spec.cleanup(); } catch {}
    });

    test('initializes, exposes handles and normalizes parameterized raw queries', async () => {
      expect(ds.isInitialized).toBe(true);
      expect(ds.getClient()).toBeTruthy();
      expect(ds.getDrizzle()).toBeTruthy();

      const insertSql = `INSERT INTO ${spec.tableName} (name, age) VALUES (${spec.placeholder(0)}, ${spec.placeholder(1)})`;
      const insertRows = await ds.query(insertSql, ['Raw', 20]);
      expect(insertRows).toEqual([]);

      const rows = await ds.query<{ name: string; age: number }>(
        `SELECT name, age FROM ${spec.tableName} WHERE name = ${spec.placeholder(0)}`,
        ['Raw'],
      );
      expect(Array.isArray(rows)).toBe(true);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'Raw', age: 20 });

      const noParams = await ds.query<{ name: string }>(`SELECT name FROM ${spec.tableName} WHERE age = 20`);
      expect(Array.isArray(noParams)).toBe(true);
      expect(noParams).toHaveLength(1);
      expect(noParams[0]).toMatchObject({ name: 'Raw' });

      const deleteRows = await ds.query(
        `DELETE FROM ${spec.tableName} WHERE name = ${spec.placeholder(0)}`,
        ['Raw'],
      );
      expect(deleteRows).toEqual([]);
      expect(await ds.query(`SELECT name FROM ${spec.tableName}`)).toEqual([]);
    });

    test('supports repository CRUD through DatabaseModule.forFeature', async () => {
      const created = await repo.create({ name: 'Ada', age: 36 });
      expect(typeof created.id).toBe('number');
      expect(created.id).toBeGreaterThan(0);
      expect(created.name).toBe('Ada');
      expect(created.age).toBe(36);

      const found = await repo.findOne(created.id);
      expect(found).toMatchObject({ id: created.id, name: 'Ada', age: 36 });
      expect(await repo.findOne(created.id + 100000)).toBeNull();

      const all = await repo.findAll();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ id: created.id, name: 'Ada', age: 36 });

      expect(await repo.findBy({ name: 'Ada' })).toHaveLength(1);
      expect(await repo.findBy({ name: 'Ada', age: 36 })).toHaveLength(1);
      expect(await repo.findBy({ name: 'Nobody' })).toHaveLength(0);

      const updated = await repo.update(created.id, { age: 37 });
      expect(updated).toMatchObject({ id: created.id, name: 'Ada', age: 37 });

      // Setting the same value must still return the row (MySQL affectedRows is 0 unchanged).
      const updatedSame = await repo.update(created.id, { age: 37 });
      expect(updatedSame).toMatchObject({ id: created.id, name: 'Ada', age: 37 });

      expect(await repo.update(created.id + 100000, { age: 1 })).toBeNull();

      expect(await repo.count()).toBe(1);
      expect(await repo.count({ name: 'Ada' })).toBe(1);
      expect(await repo.count({ name: 'Nobody' })).toBe(0);

      expect(await repo.delete(created.id)).toBe(true);
      expect(await repo.delete(created.id)).toBe(false);
      expect(await repo.count()).toBe(0);
    });

    test('commits transactions and routes raw queries through the tx connection', async () => {
      const committedId = await ds.transaction(async (tx) => {
        expect(tx.isInitialized).toBe(true);
        const txRepo = tx.getRepository<any>(spec.entityClass);
        const row = await txRepo.create({ name: 'TxCommit', age: 5 });
        expect(row.name).toBe('TxCommit');

        const seen = await tx.query<{ name: string }>(
          `SELECT name FROM ${spec.tableName} WHERE id = ${spec.placeholder(0)}`,
          [row.id],
        );
        expect(Array.isArray(seen)).toBe(true);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ name: 'TxCommit' });
        return row.id;
      }, { isolationLevel: 'serializable', readOnly: false });

      expect(await repo.findOne(committedId)).toMatchObject({ name: 'TxCommit', age: 5 });
      await repo.delete(committedId);
      expect(await repo.count()).toBe(0);
    });

    test('applies requested isolation levels and supports nested savepoint transactions', async () => {
      if (spec.readIsolation) {
        const isolation = await ds.transaction(async (tx) => spec.readIsolation!(tx), {
          isolationLevel: 'serializable',
        });
        expect(isolation.toLowerCase()).toContain('serializable');
      }

      const outerId = await ds.transaction(async (tx) => {
        const outer = await tx.getRepository<any>(spec.entityClass).create({ name: 'Outer', age: 1 });

        // Nested transaction that is caught inside the outer transaction: only the
        // nested insert is rolled back (savepoint), the outer insert commits.
        await tx.transaction(async (nested) => {
          await nested.getRepository<any>(spec.entityClass).create({ name: 'InnerRollback', age: 2 });
          throw new Error('nested rollback');
        }).catch((error: Error) => {
          expect(error.message).toBe('nested rollback');
        });

        // Nested transaction that commits (releases savepoint) stays part of outer.
        await tx.transaction(async (nested) => {
          await nested.getRepository<any>(spec.entityClass).create({ name: 'InnerCommit', age: 3 });
        });

        return outer.id;
      });

      expect(await repo.findOne(outerId)).toMatchObject({ name: 'Outer', age: 1 });
      expect(await repo.count({ name: 'InnerRollback' })).toBe(0);
      expect(await repo.count({ name: 'InnerCommit' })).toBe(1);
      expect(await repo.count()).toBe(2);

      await repo.delete(outerId);
      const inner = await repo.findBy({ name: 'InnerCommit' });
      await repo.delete(inner[0].id);
      expect(await repo.count()).toBe(0);
    });

    test('rolls back transactions when the callback throws', async () => {
      await expect(ds.transaction(async (tx) => {
        const txRepo = tx.getRepository<any>(spec.entityClass);
        const row = await txRepo.create({ name: 'TxRollback', age: 6 });
        expect(row.name).toBe('TxRollback');
        throw new Error('forced rollback');
      })).rejects.toThrow('forced rollback');

      expect(await repo.count({ name: 'TxRollback' })).toBe(0);
      expect(await repo.count()).toBe(0);
    });

    test('enforces read-only transactions and stays usable afterwards', async () => {
      // Reads work inside a read-only transaction.
      const countInReadOnly = await ds.transaction(async (tx) => {
        const txRepo = tx.getRepository<any>(spec.entityClass);
        return txRepo.count();
      }, { isolationLevel: 'serializable', readOnly: true });
      expect(countInReadOnly).toBe(0);

      // Writes are rejected inside a read-only transaction and nothing leaks.
      let writeError: any;
      try {
        await ds.transaction(async (tx) => {
          const txRepo = tx.getRepository<any>(spec.entityClass);
          await txRepo.create({ name: 'TxReadOnly', age: 7 });
        }, { readOnly: true });
      } catch (error) {
        writeError = error;
      }
      expect(writeError).toBeTruthy();
      expect(await repo.count({ name: 'TxReadOnly' })).toBe(0);

      // Raw writes through tx.query() are rejected too.
      let rawWriteError: any;
      try {
        await ds.transaction(async (tx) => {
          await tx.query(
            `INSERT INTO ${spec.tableName} (name, age) VALUES (${spec.placeholder(0)}, ${spec.placeholder(1)})`,
            ['RawReadOnly', 9],
          );
        }, { readOnly: true });
      } catch (error) {
        rawWriteError = error;
      }
      expect(rawWriteError).toBeTruthy();
      expect(await repo.count({ name: 'RawReadOnly' })).toBe(0);

      const probe = await repo.create({ name: 'AfterReadOnly', age: 8 });
      expect(probe.id).toBeGreaterThan(0);
      expect(await repo.delete(probe.id)).toBe(true);
      expect(await repo.count()).toBe(0);
    });

    test('destroy closes the driver client and resets state', async () => {
      const client = ds.getClient();
      await ds.destroy();
      expect(ds.isInitialized).toBe(false);
      expect(ds.getClient()).toBeNull();
      expect(ds.getDatabase()).toBeNull();
      expect(ds.getDrizzle()).toBeNull();
      expect(() => ds.getRepository(spec.entityClass)).toThrow('DataSource is not initialized');
      await expect(ds.query('SELECT 1')).rejects.toThrow('DataSource is not initialized');
      await expect(ds.transaction(async () => 1)).rejects.toThrow('DataSource is not initialized');
      await spec.verifyClosed(client);
      await ds.destroy(); // idempotent
    });
  });
}

// ---------------------------------------------------------------------------
// SQL drivers
// ---------------------------------------------------------------------------

class PgLiveUser {
  id!: number;
  name!: string;
  age!: number;
}
const pgTableName = `orbit_live_pg_users_${runSuffix}`;
const pgUsers = pgTable(pgTableName, {
  id: serial('id').primaryKey(),
  name: pgText('name').notNull(),
  age: pgInteger('age').notNull().default(0),
});
defineSqlDriverSuite({
  title: 'PostgreSQL',
  type: 'postgres',
  url: PG_URL ?? '',
  skip: !pgReady,
  entityClass: PgLiveUser,
  table: pgUsers,
  tableName: pgTableName,
  createTableSql: `CREATE TABLE ${pgTableName} (id SERIAL PRIMARY KEY, name TEXT NOT NULL, age INTEGER NOT NULL DEFAULT 0)`,
  dropTableSql: `DROP TABLE IF EXISTS ${pgTableName}`,
  placeholder: (index) => `$${index + 1}`,
  adminFactory: async () => {
    const ns: any = await import('pg');
    const pg = ns.default ?? ns;
    const pool = new pg.Pool({ connectionString: PG_URL! });
    return {
      exec: async (sql: string) => { await pool.query(sql); },
      close: async () => { await pool.end(); },
    };
  },
  verifyClosed: async (client: any) => {
    await expect(client.query('SELECT 1')).rejects.toThrow();
  },
  readIsolation: async (tx) => {
    const rows = await tx.query<{ transaction_isolation: string }>('SHOW transaction_isolation');
    return rows[0].transaction_isolation;
  },
});

class MysqlLiveUser {
  id!: number;
  name!: string;
  age!: number;
}
const mysqlTableName = `orbit_live_mysql_users_${runSuffix}`;
const mysqlUsers = mysqlTable(mysqlTableName, {
  id: mysqlInteger('id').autoincrement().primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  age: mysqlInteger('age').notNull().default(0),
});
defineSqlDriverSuite({
  title: 'MySQL',
  type: 'mysql',
  url: MYSQL_URL ?? '',
  skip: !mysqlReady,
  entityClass: MysqlLiveUser,
  table: mysqlUsers,
  tableName: mysqlTableName,
  createTableSql: `CREATE TABLE ${mysqlTableName} (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(255) NOT NULL, age INT NOT NULL DEFAULT 0) ENGINE=InnoDB`,
  dropTableSql: `DROP TABLE IF EXISTS ${mysqlTableName}`,
  placeholder: () => '?',
  adminFactory: async () => {
    const ns: any = await import('mysql2/promise');
    const mysql = typeof ns.createPool === 'function' ? ns : (ns.default ?? ns);
    const pool = mysql.createPool(MYSQL_URL!);
    return {
      exec: async (sql: string) => { await pool.query(sql); },
      close: async () => { await pool.end(); },
    };
  },
  verifyClosed: async (client: any) => {
    await expect(client.query('SELECT 1')).rejects.toThrow();
  },
  readIsolation: async (tx) => {
    // MySQL applies SET TRANSACTION to the next transaction only; the session
    // variable @@transaction_isolation keeps the session default, so read the
    // active transaction's isolation from performance_schema when available.
    try {
      const rows = await tx.query<{ ISOLATION_LEVEL: string }>(
        'SELECT ISOLATION_LEVEL FROM performance_schema.events_transactions_current WHERE THREAD_ID = PS_CURRENT_THREAD_ID()',
      );
      if (rows.length > 0) return rows[0].ISOLATION_LEVEL;
    } catch {
      // performance_schema may be disabled; fall back to the session variable.
    }
    const rows = await tx.query<{ iso: string }>('SELECT @@transaction_isolation AS iso');
    return rows[0].iso;
  },
});

class SqliteLiveUser {
  id!: number;
  name!: string;
  age!: number;
}
const sqliteTableName = `orbit_live_sqlite_users_${runSuffix}`;
const sqliteUsers = sqliteTable(sqliteTableName, {
  id: sqliteInteger('id').primaryKey({ autoIncrement: true }),
  name: sqliteText('name').notNull(),
  age: sqliteInteger('age').notNull().default(0),
});
defineSqlDriverSuite({
  title: 'SQLite (local file)',
  type: 'sqlite',
  url: sqliteUrl,
  skip: false,
  entityClass: SqliteLiveUser,
  table: sqliteUsers,
  tableName: sqliteTableName,
  createTableSql: `CREATE TABLE ${sqliteTableName} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INTEGER NOT NULL DEFAULT 0)`,
  dropTableSql: `DROP TABLE IF EXISTS ${sqliteTableName}`,
  placeholder: () => '?',
  adminFactory: async () => {
    const Database = (await import('bun:sqlite')).default;
    const db = new Database(sqlitePath);
    return {
      exec: async (sql: string) => { db.exec(sql); },
      close: async () => { db.close(); },
    };
  },
  verifyClosed: (client: any) => {
    expect(() => {
      const statement = client.query('SELECT 1');
      if (statement && typeof statement.all === 'function') statement.all();
    }).toThrow();
  },
  cleanup: () => removeSqliteFiles(sqlitePath),
});

class LibsqlLiveUser {
  id!: number;
  name!: string;
  age!: number;
}
const libsqlTableName = `orbit_live_libsql_users_${runSuffix}`;
const libsqlUsers = sqliteTable(libsqlTableName, {
  id: sqliteInteger('id').primaryKey({ autoIncrement: true }),
  name: sqliteText('name').notNull(),
  age: sqliteInteger('age').notNull().default(0),
});
defineSqlDriverSuite({
  title: 'LibSQL (local file, or ORBIT_TEST_LIBSQL_URL)',
  type: 'libsql',
  url: libsqlUrl,
  skip: !libsqlReady,
  entityClass: LibsqlLiveUser,
  table: libsqlUsers,
  tableName: libsqlTableName,
  createTableSql: `CREATE TABLE ${libsqlTableName} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INTEGER NOT NULL DEFAULT 0)`,
  dropTableSql: `DROP TABLE IF EXISTS ${libsqlTableName}`,
  placeholder: () => '?',
  authToken: LIBSQL_AUTH_TOKEN,
  adminFactory: async () => {
    const { createClient } = await import('@libsql/client');
    const config: Record<string, any> = { url: libsqlUrl };
    if (LIBSQL_AUTH_TOKEN) config.authToken = LIBSQL_AUTH_TOKEN;
    const client = createClient(config as any);
    return {
      exec: async (sql: string) => { await client.execute(sql); },
      close: async () => { client.close(); },
    };
  },
  verifyClosed: async (client: any) => {
    await expect(client.execute('SELECT 1')).rejects.toThrow();
  },
  cleanup: LIBSQL_REMOTE_URL ? undefined : () => removeSqliteFiles(libsqlLocalPath),
});

// ---------------------------------------------------------------------------
// MongoDB (native driver only - no Drizzle, no SQL, no Drizzle repositories)
// ---------------------------------------------------------------------------

describe.skipIf(!mongoReady)('MongoDB live driver', () => {
  const mongoUrl = MONGO_URL ?? '';
  const collectionName = `orbit_live_mongo_users_${runSuffix}`;
  let ds: BunDataSource;
  let admin: any;

  beforeAll(async () => {
    const { MongoClient } = await import('mongodb');
    admin = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 3000 });
    await admin.connect();
    await admin.db(MONGO_DB).command({ ping: 1 });

    ds = new BunDataSource({
      type: 'mongodb',
      url: mongoUrl,
      database: MONGO_DB,
      pool: { acquireTimeoutMs: 3000 },
    });
    await ds.initialize();
  });

  afterAll(async () => {
    try { await admin?.db(MONGO_DB).collection(collectionName).drop(); } catch {}
    try { if (ds?.isInitialized) await ds.destroy(); } catch {}
    try { await admin?.close(); } catch {}
  });

  test('initializes, pings through getDatabase()/getClient() and reports unsupported capabilities clearly', async () => {
    expect(ds.isInitialized).toBe(true);
    expect(ds.getDrizzle()).toBeNull();
    expect(ds.getDatabase()).toBeTruthy();
    expect(ds.getDatabase().databaseName).toBe(MONGO_DB);
    expect(ds.getClient()).toBeTruthy();
    expect(typeof ds.getClient().db).toBe('function');

    const ping = await ds.getDatabase().command({ ping: 1 });
    expect(ping.ok).toBe(1);
    const clientPing = await ds.getClient().db(MONGO_DB).command({ ping: 1 });
    expect(clientPing.ok).toBe(1);

    await expect(ds.query('SELECT 1')).rejects.toThrow('Raw SQL queries are not supported for MongoDB');
    expect(() => ds.getRepository(class LiveMongoEntity {})).toThrow('MongoDB does not support Drizzle repositories');
    await expect(ds.transaction(async () => 1)).rejects.toThrow('MongoDB transactions are not supported');
  });

  test('supports native collection CRUD through getDatabase()', async () => {
    const collection = ds.getDatabase().collection(collectionName);

    const inserted = await collection.insertOne({ name: 'Ada', age: 36 });
    expect(inserted.insertedId).toBeTruthy();

    const found = await collection.findOne({ name: 'Ada' });
    expect(found).toMatchObject({ name: 'Ada', age: 36 });

    const all = await collection.find({}).toArray();
    expect(all).toHaveLength(1);

    const updated = await collection.updateOne({ name: 'Ada' }, { $set: { age: 37 } });
    expect(updated.modifiedCount).toBe(1);
    expect(await collection.findOne({ name: 'Ada' })).toMatchObject({ age: 37 });

    const deleted = await collection.deleteOne({ name: 'Ada' });
    expect(deleted.deletedCount).toBe(1);
    expect(await collection.countDocuments({})).toBe(0);
  });

  test('parses the database name from connection URLs (path, query string and default)', async () => {
    const base = new URL(mongoUrl);

    // URL path wins when options.database is not provided; query params are ignored.
    const withPath = new URL(mongoUrl);
    withPath.pathname = `/${MONGO_DB}`;
    withPath.searchParams.set('appName', 'orbit-live-test');
    const dsFromUrl = new BunDataSource({ type: 'mongodb', url: withPath.toString() });
    await dsFromUrl.initialize();
    try {
      expect(dsFromUrl.getDatabase().databaseName).toBe(MONGO_DB);
      expect((await dsFromUrl.getDatabase().command({ ping: 1 })).ok).toBe(1);
    } finally {
      await dsFromUrl.destroy();
    }

    // Empty path with no database option falls back to "app" instead of an empty name.
    const emptyPath = new URL(mongoUrl);
    emptyPath.pathname = '/';
    const dsDefault = new BunDataSource({ type: 'mongodb', url: emptyPath.toString() });
    await dsDefault.initialize();
    try {
      expect(dsDefault.getDatabase().databaseName).toBe('app');
      expect((await dsDefault.getDatabase().command({ ping: 1 })).ok).toBe(1);
    } finally {
      await dsDefault.destroy();
    }
    expect(base.protocol).toMatch(/^mongodb/);
  });

  test('lifecycle hooks close the native MongoClient', async () => {
    const ds1 = new BunDataSource({
      type: 'mongodb',
      url: mongoUrl,
      database: MONGO_DB,
      pool: { acquireTimeoutMs: 3000 },
    });
    await ds1.initialize();
    const client1 = ds1.getClient();
    await ds1.onModuleDestroy();
    expect(ds1.isInitialized).toBe(false);
    expect(ds1.getClient()).toBeNull();
    await expect(client1.db(MONGO_DB).command({ ping: 1 })).rejects.toThrow();

    const ds2 = new BunDataSource({
      type: 'mongodb',
      url: mongoUrl,
      database: MONGO_DB,
      pool: { acquireTimeoutMs: 3000 },
    });
    await ds2.initialize();
    const client2 = ds2.getClient();
    await ds2.onApplicationShutdown('SIGTERM');
    expect(ds2.isInitialized).toBe(false);
    expect(ds2.getClient()).toBeNull();
    await expect(client2.db(MONGO_DB).command({ ping: 1 })).rejects.toThrow();
  });

  test('destroy closes the MongoClient and resets state', async () => {
    const client = ds.getClient();
    const dbName = ds.getDatabase().databaseName;
    await ds.destroy();
    expect(ds.isInitialized).toBe(false);
    expect(ds.getClient()).toBeNull();
    expect(ds.getDatabase()).toBeNull();
    expect(ds.getDrizzle()).toBeNull();
    await expect(ds.query('SELECT 1')).rejects.toThrow('DataSource is not initialized');
    await expect(ds.transaction(async () => 1)).rejects.toThrow('DataSource is not initialized');
    await expect(client.db(dbName).command({ ping: 1 })).rejects.toThrow();
    await ds.destroy(); // idempotent
  });
});
