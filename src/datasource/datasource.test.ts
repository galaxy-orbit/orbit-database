import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { BunDataSource, createDataSource } from './datasource';
import { DatabaseModule, DATA_SOURCE, DATABASE_OPTIONS } from '../index';
import { Container } from '@galaxy-stack/orbit-core';
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core';

describe('BunDataSource lifecycle (sqlite)', () => {
  test('initializes bun:sqlite, supports raw query and transaction + repository registration', async () => {
    const ds = new BunDataSource({ type: 'sqlite', url: 'file::memory:' });
    expect(ds.isInitialized).toBe(false);
    expect(ds.getDrizzle()).toBeNull();
    expect(ds.getClient()).toBeNull();

    await ds.initialize();
    expect(ds.isInitialized).toBe(true);
    expect(ds.getDrizzle()).toBeTruthy();
    expect(ds.getClient()).toBeTruthy();

    const users = sqliteTable('users', {
      id: integer('id').primaryKey({ autoIncrement: true }),
      email: text('email').notNull(),
    });
    ds.getClient().exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL)');

    await ds.query("INSERT INTO users (email) VALUES ('a@b.c')");
    const rows = await ds.query<any>('SELECT * FROM users');
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe('a@b.c');

    class User { id!: number; email!: string; }

    // getRepository before table registration throws with guidance
    expect(() => ds.getRepository(User)).toThrow('No table registered for entity: User');
    ds.registerTable(User, users);
    const repo = ds.getRepository(User);
    expect(ds.getRepository(User)).toBe(repo); // cached

    const created = await repo.create({ email: 'repo@orbit.dev' } as any);
    expect(created.email).toBe('repo@orbit.dev');
    expect(await repo.count()).toBe(2);
    expect(await repo.findOne(created.id)).toMatchObject({ email: 'repo@orbit.dev' });

    // transaction with drizzle tx + isolation options
    const txResult = await ds.transaction(async (tx) => {
      expect(tx.isInitialized).toBe(true);
      const txRepo = tx.getRepository<any>(User);
      const inserted = await txRepo.create({ email: 'tx@orbit.dev' } as any);
      return inserted.id;
    }, { isolationLevel: 'serializable', readOnly: false });
    expect(typeof txResult).toBe('number');
    expect(await repo.count()).toBe(3);

    // re-registering a table drops the cached repository
    ds.registerTable(User, users);
    expect(ds.getRepository(User)).not.toBe(repo);

    await ds.destroy();
    expect(ds.isInitialized).toBe(false);
    expect(ds.getDrizzle()).toBeNull();
    expect(() => ds.getRepository(User)).toThrow('DataSource is not initialized');
    await expect(ds.query('SELECT 1')).rejects.toThrow('DataSource is not initialized');
    await expect(ds.transaction(async () => 1)).rejects.toThrow('DataSource is not initialized');
    await ds.destroy(); // idempotent
  });

  test('builds a sqlite connection URL from database option', async () => {
    const ds = new BunDataSource({ type: 'sqlite' });
    await ds.initialize();
    expect(ds.isInitialized).toBe(true);
    await ds.destroy();
  });

  test('driver connect failures are wrapped, not initialized and leave no client', async () => {
    const libsql = createDataSource({ type: 'libsql', url: 'file:/dev/null/orbit/nope.db' });
    await expect(libsql.initialize()).rejects.toThrow('LibSQL initialization failed');
    expect(libsql.isInitialized).toBe(false);
    expect(libsql.getClient()).toBeNull();
    expect(libsql.getDatabase()).toBeNull();

    const mysql = createDataSource({ type: 'mysql', url: 'not-a-url' });
    await expect(mysql.initialize()).rejects.toThrow('MySQL initialization failed');
    expect(mysql.isInitialized).toBe(false);
    expect(mysql.getClient()).toBeNull();

    const mongo = createDataSource({ type: 'mongodb', url: 'not-a-url' });
    await expect(mongo.initialize()).rejects.toThrow('MongoDB initialization failed');
    expect(mongo.isInitialized).toBe(false);
    expect(mongo.getClient()).toBeNull();
  });

  test('unreachable servers fail fast during initialize with acquireTimeoutMs', async () => {
    const postgres = createDataSource({
      type: 'postgres',
      url: 'postgres://u:p@127.0.0.1:1/app',
      pool: { acquireTimeoutMs: 250 },
    });
    await expect(postgres.initialize()).rejects.toThrow('PostgreSQL initialization failed');
    expect(postgres.isInitialized).toBe(false);

    const mysql = createDataSource({
      type: 'mysql',
      url: 'mysql://root@127.0.0.1:1/app',
      pool: { acquireTimeoutMs: 250 },
    });
    await expect(mysql.initialize()).rejects.toThrow('MySQL initialization failed');
    expect(mysql.isInitialized).toBe(false);

    const mongo = createDataSource({
      type: 'mongodb',
      url: 'mongodb://127.0.0.1:1/app',
      pool: { acquireTimeoutMs: 250 },
    });
    await expect(mongo.initialize()).rejects.toThrow('MongoDB initialization failed');
    expect(mongo.isInitialized).toBe(false);
  });

  test('buildConnectionUrl encodes credentials and supports mongodb/libsql defaults (via mocked drivers)', async () => {
    const seen: any[] = [];
    const mongo = new BunDataSource({
      type: 'mongodb', username: 'user name', password: 'p@ss', host: 'mongo.local', database: 'appdb',
    });
    (mongo as any).initializeMongodb = async (url: string) => { seen.push(url); };
    await mongo.initialize();
    expect(seen[0]).toBe('mongodb://user%20name:p%40ss@mongo.local:27017/appdb');

    const mongoDefault = new BunDataSource({ type: 'mongodb' });
    (mongoDefault as any).initializeMongodb = async (url: string) => { seen.push(url); };
    await mongoDefault.initialize();
    expect(seen[1]).toBe('mongodb://localhost:27017/app');

    const libsql = new BunDataSource({ type: 'libsql', database: 'local.db' });
    (libsql as any).initializeLibsql = async (url: string) => { seen.push(url); };
    await libsql.initialize();
    expect(seen[2]).toBe('file:local.db');

    const libsqlHosted = new BunDataSource({ type: 'libsql', host: 'db.turso.io', port: 443, database: 'prod' });
    (libsqlHosted as any).initializeLibsql = async (url: string) => { seen.push(url); };
    await libsqlHosted.initialize();
    expect(seen[3]).toBe('libsql://db.turso.io:443/prod');
  });

  test('buildConnectionUrl defaults for postgres/mysql/sqlite (via mocked drivers)', async () => {
    const seen: any[] = [];
    const fakeDb = { transaction: undefined, execute: undefined };
    const ds = new BunDataSource({
      type: 'postgres', host: 'db.local', username: 'u', password: 'p', database: 'prod',
    });
    (ds as any).initializePostgres = async (url: string) => { seen.push(url); };
    await ds.initialize();
    expect(seen[0]).toBe('postgres://u:p@db.local:5432/prod');

    const ds2 = new BunDataSource({ type: 'mysql', database: 'm' });
    (ds2 as any).initializeMysql = async (url: string) => { seen.push(url); };
    await ds2.initialize();
    expect(seen[1]).toBe('mysql://localhost:3306/m');

    const ds3 = new BunDataSource({ type: 'postgres' });
    (ds3 as any).initializePostgres = async (url: string) => { seen.push(url); };
    await ds3.initialize();
    expect(seen[2]).toBe('postgres://localhost:5432/app');
  });

  test('transaction falls back to fn(this) when db has no transaction(); options map to config', async () => {
    const ds = new BunDataSource({ type: 'sqlite', url: ':memory:' });
    await ds.initialize();
    (ds as any).db = { ...(ds as any).db, transaction: undefined, execute: undefined };
    const seen: any[] = [];
    (ds as any).client = { query: async (sql: string, params: any[]) => { seen.push([sql, params]); return { rows: [{ ok: 1 }] }; } };

    const result = await ds.transaction(async (tx) => {
      expect(tx).toBe(ds);
      return 'fallback';
    });
    expect(result).toBe('fallback');

    const raw = await ds.query<any>('SELECT 1', [1]);
    expect(raw).toEqual([{ ok: 1 }]);
    expect(seen).toEqual([['SELECT 1', [1]]]);

    // no execute and no client.query -> unsupported
    (ds as any).client = {};
    await expect(ds.query('SELECT 1')).rejects.toThrow('Raw query not supported');

    // buildTransactionConfig mapping
    expect((ds as any).buildTransactionConfig(undefined)).toBeUndefined();
    expect((ds as any).buildTransactionConfig({})).toBeUndefined();
    expect((ds as any).buildTransactionConfig({ isolationLevel: 'read committed' })).toEqual({ isolationLevel: 'read committed' });
    expect((ds as any).buildTransactionConfig({ readOnly: true })).toEqual({ accessMode: 'read only' });
    expect((ds as any).buildTransactionConfig({ isolationLevel: 'repeatable read', readOnly: true })).toEqual({
      isolationLevel: 'repeatable read', accessMode: 'read only',
    });

    // db.execute path returns result.rows or bare result
    let executeResult: any = { rows: [{ a: 1 }] };
    (ds as any).db = { execute: async () => executeResult };
    expect(await ds.query('SELECT 1')).toEqual([{ a: 1 }]);
    executeResult = [{ a: 2 }];
    expect(await ds.query('SELECT 1')).toEqual([{ a: 2 }]);

    await ds.destroy();
  });

  test('lifecycle hooks close the pool and expose getDatabase()', async () => {
    const ds = new BunDataSource({ type: 'sqlite', url: ':memory:' });
    await ds.initialize();
    expect(ds.getDatabase()).toBe(ds.getDrizzle());
    let closeCount = 0;
    (ds as any).client = { close: () => { closeCount++; } };
    await ds.onModuleDestroy();
    expect(closeCount).toBe(1);
    expect(ds.isInitialized).toBe(false);
    await ds.onApplicationShutdown('SIGTERM'); // idempotent once destroyed
    expect(closeCount).toBe(1);

    const ds2 = new BunDataSource({ type: 'sqlite', url: ':memory:' });
    await ds2.initialize();
    let ended = false;
    (ds2 as any).client = { end: async () => { ended = true; } };
    await ds2.onApplicationShutdown('SIGTERM');
    expect(ended).toBe(true);
    expect(ds2.isInitialized).toBe(false);
  });

  test('query normalizes mysql tuples and driver DML headers via mocked connections', async () => {
    const ds = new BunDataSource({ type: 'sqlite', url: ':memory:' });
    await ds.initialize();
    (ds as any).driver = 'mysql';
    (ds as any).client = {
      query: async (sql: string) => (
        sql.includes('INSERT')
          ? [{ fieldCount: 0, affectedRows: 1, insertId: 3 }, null]
          : [[{ id: 1, name: 'row' }], [{ name: 'id' }, { name: 'name' }]]
      ),
    };
    expect(await ds.query('SELECT * FROM t')).toEqual([{ id: 1, name: 'row' }]);
    expect(await ds.query('INSERT INTO t (name) VALUES (?)', ['row'])).toEqual([]);
    await ds.destroy();
  });

  test('destroy uses client.end when present, else client.close', async () => {
    const ds = new BunDataSource({ type: 'sqlite', url: ':memory:' });
    await ds.initialize();
    let ended = false;
    (ds as any).client = { end: async () => { ended = true; } };
    await ds.destroy();
    expect(ended).toBe(true);

    const ds2 = new BunDataSource({ type: 'sqlite', url: ':memory:' });
    await ds2.initialize();
    let closed = false;
    (ds2 as any).client = { close: () => { closed = true; } };
    await ds2.destroy();
    expect(closed).toBe(true);
  });
});

describe('DatabaseModule wiring', () => {
  test('forRoot provides initialized DATA_SOURCE + BunDataSource alias', async () => {
    const mod = DatabaseModule.forRoot({ type: 'sqlite', url: ':memory:' });
    expect(mod.module).toBe(DatabaseModule);
    expect(mod.global).toBe(true);
    expect(mod.exports).toContain(DATA_SOURCE);
    expect(mod.exports).toContain(BunDataSource);

    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const ds = await container.resolve<BunDataSource>(DATA_SOURCE as any);
    expect(ds).toBeInstanceOf(BunDataSource);
    expect(ds.isInitialized).toBe(true);
    expect(await container.resolve(BunDataSource)).toBe(ds);
    expect(await container.resolve(DATABASE_OPTIONS as any)).toMatchObject({ type: 'sqlite' });
    await ds.destroy();
  });

  test('forRootAsync resolves options and forRoot honors isGlobal:false', async () => {
    expect(DatabaseModule.forRoot({ type: 'sqlite', url: ':memory:', isGlobal: false }).global).toBe(false);
    const asyncMod = DatabaseModule.forRootAsync({
      useFactory: async () => ({ type: 'sqlite' as const, url: ':memory:' }),
    });
    const container = new Container();
    container.registerMany(asyncMod.providers as any[]);
    const ds = await container.resolve<BunDataSource>(DATA_SOURCE as any);
    expect(ds.isInitialized).toBe(true);
    await ds.destroy();
  });

  test('forFeature registers tables and resolves repository providers', async () => {
    class Thing { id!: number; name!: string; }
    const things = sqliteTable('things', {
      id: integer('id').primaryKey({ autoIncrement: true }),
      name: text('name').notNull(),
    });
    const root = DatabaseModule.forRoot({ type: 'sqlite', url: ':memory:' });
    const feature = DatabaseModule.forFeature([Thing], new Map([[Thing, things]]));
    expect(feature.module).toBe(DatabaseModule);
    expect(feature.exports).toEqual(['REPOSITORY_Thing']);

    const container = new Container();
    container.registerMany(root.providers as any[]);
    container.registerMany(feature.providers as any[]);
    const ds = await container.resolve<BunDataSource>(DATA_SOURCE as any);
    ds.getClient().exec('CREATE TABLE things (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
    const repo = await container.resolve<any>('REPOSITORY_Thing');
    const created = await repo.create({ name: 'widget' });
    expect(created.name).toBe('widget');

    // missing table mapping -> getRepository throws
    const missing = DatabaseModule.forFeature([Thing], new Map());
    const c2 = new Container();
    c2.registerMany(root.providers as any[]);
    c2.registerMany(missing.providers as any[]);
    const ds2 = await c2.resolve<BunDataSource>(DATA_SOURCE as any);
    await expect(c2.resolve('REPOSITORY_Thing')).rejects.toThrow('No table registered for entity: Thing');
    await ds.destroy();
    await ds2.destroy();
  });
});
