import type {
  DatabaseModuleOptions,
  DataSource,
  TransactionOptions,
  Repository,
} from '../interfaces/database.interface';
import { DrizzleRepository } from '../repository/base.repository';

type DriverType = DatabaseModuleOptions['type'];

const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const SUPPORTED_TYPES: DriverType[] = ['postgres', 'mysql', 'sqlite', 'libsql', 'mongodb'];

function isModuleNotFoundError(error: unknown): boolean {
  const e = error as any;
  if (!e) return false;
  if (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND') return true;
  if (e.name === 'ResolveMessage') return true;
  return /Cannot find (module|package)/i.test(String(e.message ?? ''));
}

function errorMessage(error: unknown): string {
  const e = error as any;
  const message = e?.message ?? e?.cause?.message ?? e?.code;
  if (message !== undefined && message !== null && String(message).length > 0) {
    return String(message);
  }
  const stringified = String(error ?? '');
  if (stringified && stringified !== '[object Object]') return stringified;
  return e?.name || 'unknown error';
}

export class BunDataSource implements DataSource {
  private _isInitialized = false;
  private db: any = null;
  private client: any = null;
  private driver: DriverType | null = null;
  private readonly options: DatabaseModuleOptions;
  private readonly repositories: Map<any, Repository<any>> = new Map();
  private readonly tables: Map<any, any> = new Map();
  private sqliteTxDepth = 0;
  private sqliteReadOnlyDepth = 0;
  private mysqlTxDepth = 0;

  constructor(options: DatabaseModuleOptions) {
    this.options = options;
  }

  get isInitialized(): boolean {
    return this._isInitialized;
  }

  async initialize(): Promise<void> {
    if (this._isInitialized) return;

    const { type } = this.options;
    if (!SUPPORTED_TYPES.includes(type)) {
      throw new Error(`Unsupported database type: ${type}`);
    }

    const connectionUrl = this.options.url || this.buildConnectionUrl();

    try {
      switch (type) {
        case 'postgres':
          await this.initializePostgres(connectionUrl);
          break;
        case 'mysql':
          await this.initializeMysql(connectionUrl);
          break;
        case 'sqlite':
          await this.initializeSqlite(connectionUrl);
          break;
        case 'libsql':
          await this.initializeLibsql(connectionUrl);
          break;
        case 'mongodb':
          await this.initializeMongodb(connectionUrl);
          break;
      }
      this.driver = type;
      this._isInitialized = true;
    } catch (error) {
      // Ensure a failed initialization never leaves a half-open client behind.
      await this.closeQuietly();
      this.driver = null;
      this._isInitialized = false;
      throw error;
    }
  }

  private async initializePostgres(url: string): Promise<void> {
    let pg: any;
    try {
      const ns: any = await import('pg');
      pg = typeof ns.Pool === 'function' ? ns : (ns.default ?? ns);
    } catch (error) {
      if (!isModuleNotFoundError(error)) {
        throw new Error(`PostgreSQL initialization failed: ${errorMessage(error)}`);
      }
      await this.initializePostgresJs(url);
      return;
    }

    try {
      const PoolCtor = pg?.Pool;
      if (typeof PoolCtor !== 'function') {
        throw new Error('pg module did not export Pool');
      }
      const pool = this.options.pool;
      const config: Record<string, any> = { connectionString: url };
      if (pool?.max !== undefined) config.max = pool.max;
      if (pool?.min !== undefined) config.min = pool.min;
      if (pool?.idleTimeoutMs !== undefined) config.idleTimeoutMillis = pool.idleTimeoutMs;
      config.connectionTimeoutMillis = pool?.acquireTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      if (this.options.ssl !== undefined) config.ssl = this.options.ssl;

      this.client = new PoolCtor(config);
      const { drizzle } = await import('drizzle-orm/node-postgres');
      this.db = drizzle(this.client);
      // Eager connectivity check so bad hosts/credentials fail during startup.
      await this.client.query('SELECT 1');
    } catch (error) {
      await this.closeQuietly();
      throw new Error(`PostgreSQL initialization failed: ${errorMessage(error)}`);
    }
  }

  /** Fallback for users who prefer the postgres.js driver (pg takes precedence). */
  private async initializePostgresJs(url: string): Promise<void> {
    let postgres: any;
    try {
      const ns: any = await import('postgres');
      postgres = ns.default ?? ns;
    } catch {
      throw new Error('No PostgreSQL driver found. Install either "pg" or "postgres" package.');
    }

    try {
      const pool = this.options.pool;
      const config: Record<string, any> = {};
      if (pool?.max !== undefined) config.max = pool.max;
      if (pool?.idleTimeoutMs !== undefined) config.idle_timeout = Math.ceil(pool.idleTimeoutMs / 1000);
      if (pool?.acquireTimeoutMs !== undefined) config.connect_timeout = Math.ceil(pool.acquireTimeoutMs / 1000);
      if (this.options.ssl !== undefined) config.ssl = this.options.ssl === true ? 'require' : this.options.ssl;

      this.client = postgres(url, config);
      const { drizzle } = await import('drizzle-orm/postgres-js');
      this.db = drizzle(this.client);
      await this.client`SELECT 1`;
    } catch (error) {
      await this.closeQuietly();
      throw new Error(`PostgreSQL initialization failed: ${errorMessage(error)}`);
    }
  }

  private async initializeSqlite(url: string): Promise<void> {
    try {
      const Database = (await import('bun:sqlite')).default;
      const { drizzle } = await import('drizzle-orm/bun-sqlite');

      const dbPath = this.resolveSqlitePath(url);
      this.client = new Database(dbPath);
      this.db = drizzle(this.client);
      this.client.query('SELECT 1 AS ok').get();
    } catch (error) {
      await this.closeQuietly();
      throw new Error(`SQLite initialization failed: ${errorMessage(error)}`);
    }
  }

  private async initializeLibsql(url: string): Promise<void> {
    try {
      const { createClient } = await import('@libsql/client');
      const { drizzle } = await import('drizzle-orm/libsql');

      const config: Record<string, any> = { url };
      if (this.options.authToken !== undefined) config.authToken = this.options.authToken;
      this.client = createClient(config as any);
      this.db = drizzle(this.client);
      await this.client.execute('SELECT 1');
    } catch (error) {
      await this.closeQuietly();
      if (isModuleNotFoundError(error)) {
        throw new Error('LibSQL initialization failed. Install "@libsql/client" package.');
      }
      throw new Error(`LibSQL initialization failed: ${errorMessage(error)}`);
    }
  }

  private async initializeMysql(url: string): Promise<void> {
    try {
      const ns: any = await import('mysql2/promise');
      const mysql = typeof ns.createPool === 'function' ? ns : (ns.default ?? ns);
      if (typeof mysql?.createPool !== 'function') {
        throw new Error('mysql2/promise module did not export createPool');
      }

      const pool = this.options.pool;
      const config: Record<string, any> = { uri: url };
      if (pool?.max !== undefined) config.connectionLimit = pool.max;
      if (pool?.idleTimeoutMs !== undefined) config.idleTimeout = pool.idleTimeoutMs;
      config.connectTimeout = pool?.acquireTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      if (this.options.ssl !== undefined) config.ssl = this.options.ssl;

      this.client = mysql.createPool(config);
      const { drizzle } = await import('drizzle-orm/mysql2');
      this.db = drizzle(this.client);
      await this.client.query('SELECT 1');
    } catch (error) {
      await this.closeQuietly();
      if (isModuleNotFoundError(error)) {
        throw new Error('MySQL initialization failed. Install "mysql2" package.');
      }
      throw new Error(`MySQL initialization failed: ${errorMessage(error)}`);
    }
  }

  private async initializeMongodb(url: string): Promise<void> {
    try {
      const ns: any = await import('mongodb');
      const MongoClient = ns.MongoClient ?? ns.default?.MongoClient;
      if (typeof MongoClient !== 'function') {
        throw new Error('mongodb module did not export MongoClient');
      }

      const pool = this.options.pool;
      const clientOptions: Record<string, any> = {
        serverSelectionTimeoutMS: pool?.acquireTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      };
      if (pool?.max !== undefined) clientOptions.maxPoolSize = pool.max;
      if (pool?.min !== undefined) clientOptions.minPoolSize = pool.min;
      if (this.options.ssl !== undefined) clientOptions.tls = Boolean(this.options.ssl);

      this.client = new MongoClient(url, clientOptions);
      await this.client.connect();

      const dbName = this.options.database || this.extractMongoDbName(url) || 'app';
      this.db = this.client.db(dbName);
      await this.db.command({ ping: 1 });
    } catch (error) {
      await this.closeQuietly();
      if (isModuleNotFoundError(error)) {
        throw new Error('MongoDB initialization failed. Install "mongodb" package.');
      }
      throw new Error(`MongoDB initialization failed: ${errorMessage(error)}`);
    }
  }

  /** Extract the database name from a mongodb:// or mongodb+srv:// connection string. */
  private extractMongoDbName(url: string): string {
    try {
      const parsed = new URL(url);
      const raw = parsed.pathname.replace(/^\/+/, '');
      return raw ? decodeURIComponent(raw) : '';
    } catch {
      return '';
    }
  }

  private resolveSqlitePath(url: string): string {
    let path = url;
    if (path.startsWith('file:')) path = path.slice('file:'.length);
    if (path.startsWith('sqlite:')) path = path.slice('sqlite:'.length);
    // file:///abs/path.db -> /abs/path.db
    if (path.startsWith('//')) path = path.slice(2);
    return path || ':memory:';
  }

  private buildConnectionUrl(): string {
    const { type, host, port, database, username, password } = this.options;

    if (type === 'sqlite') {
      return database || ':memory:';
    }

    const auth = username
      ? `${encodeURIComponent(username)}${password ? ':' + encodeURIComponent(password) : ''}@`
      : '';

    if (type === 'libsql') {
      if (!host) return `file:${database || ':memory:'}`;
      return `libsql://${auth}${host}${port ? ':' + port : ''}/${database || 'app'}`;
    }

    const defaultPort = type === 'postgres' ? 5432 : type === 'mysql' ? 3306 : 27017;

    return `${type}://${auth}${host || 'localhost'}:${port || defaultPort}/${database || 'app'}`;
  }

  async destroy(): Promise<void> {
    if (!this._isInitialized && !this.client && !this.db) return;

    const client = this.client;
    try {
      if (client) {
        if (typeof client.end === 'function') {
          await client.end();
        } else if (typeof client.close === 'function') {
          await client.close();
        }
      }
    } finally {
      this.db = null;
      this.client = null;
      this.driver = null;
      this._isInitialized = false;
      this.repositories.clear();
      this.sqliteTxDepth = 0;
      this.sqliteReadOnlyDepth = 0;
      this.mysqlTxDepth = 0;
    }
  }

  /** Orbit lifecycle hook: closes the underlying pool/driver when the app shuts down. */
  async onModuleDestroy(): Promise<void> {
    await this.destroy();
  }

  /** Orbit lifecycle hook: closes the underlying pool/driver on application shutdown. */
  async onApplicationShutdown(_signal?: string): Promise<void> {
    await this.destroy();
  }

  registerTable(entity: any, table: any): void {
    this.tables.set(entity, table);
    this.repositories.delete(entity);
  }

  getRepository<T>(entity: new () => T): Repository<T> {
    if (!this._isInitialized) {
      throw new Error('DataSource is not initialized');
    }

    if (this.resolveDriver() === 'mongodb') {
      throw new Error(
        'MongoDB does not support Drizzle repositories. Use getClient() or getDatabase() to query collections with the native MongoDB driver.',
      );
    }

    if (!this.repositories.has(entity)) {
      const table = this.tables.get(entity);
      if (!table) {
        throw new Error(`No table registered for entity: ${entity.name}. Use DatabaseModule.forFeature() to register the entity with its Drizzle table.`);
      }
      this.repositories.set(entity, new DrizzleRepository<T>(this.db, table, entity));
    }

    return this.repositories.get(entity) as Repository<T>;
  }

  async transaction<R>(
    fn: (tx: BunDataSource) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R> {
    if (!this._isInitialized || !this.db) {
      throw new Error('DataSource is not initialized');
    }

    const driver = this.resolveDriver();

    if (driver === 'mongodb') {
      throw new Error(
        'MongoDB transactions are not supported by BunDataSource. Multi-document MongoDB transactions require a replica set; use getClient() and a ClientSession directly if your deployment supports them.',
      );
    }

    // bun:sqlite's drizzle adapter cannot await/rollback async callbacks, so SQLite
    // transactions are managed explicitly with BEGIN/COMMIT/ROLLBACK and savepoints.
    if (driver === 'sqlite' && this.client && typeof this.client.exec === 'function') {
      return this.sqliteTransaction(fn, options);
    }

    // drizzle 0.29's mysql2 transaction config generates invalid SQL for
    // `SET TRANSACTION` / `START TRANSACTION READ ONLY`, so MySQL transactions
    // are managed explicitly on a dedicated pooled connection.
    if (driver === 'mysql' && this.client && typeof this.client.query === 'function') {
      return this.mysqlTransaction(fn, options);
    }

    if (typeof this.db.transaction === 'function') {
      if (driver === 'libsql') {
        return this.libsqlTransaction(fn, options);
      }
      return this.db.transaction(
        async (drizzleTx: any) => fn(this.createTxDataSource(drizzleTx, driver)),
        this.buildTransactionConfig(options),
      );
    }

    return fn(this);
  }

  /**
   * Explicit MySQL transaction on a dedicated pooled connection. Supports
   * isolation levels, read-only transactions and nested savepoints.
   * Drizzle 0.29's mysql2 adapter emits invalid SQL for SET TRANSACTION /
   * START TRANSACTION READ ONLY, so the transaction primitives are issued directly.
   */
  private async mysqlTransaction<R>(
    fn: (tx: BunDataSource) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R> {
    const baseClient = this.client;
    const ownsConnection = !!(baseClient && typeof baseClient.getConnection === 'function');
    const nested = !ownsConnection && this.mysqlTxDepth > 0;
    const savepoint = `orbit_mysql_sp_${this.mysqlTxDepth}`;

    if (nested && options?.readOnly) {
      throw new Error('Read-only nested MySQL transactions are not supported');
    }

    let connection: any = baseClient;

    try {
      if (ownsConnection) {
        connection = await baseClient.getConnection();
      }
      if (!connection || typeof connection.query !== 'function') {
        throw new Error('MySQL client is not available');
      }

      const { drizzle } = await import('drizzle-orm/mysql2');
      const txDb = drizzle(connection);

      if (nested) {
        await connection.query(`SAVEPOINT ${savepoint}`);
      } else {
        if (options?.isolationLevel) {
          await connection.query(
            `SET TRANSACTION ISOLATION LEVEL ${options.isolationLevel.toUpperCase()}`,
          );
        }
        await connection.query(options?.readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
      }

      this.mysqlTxDepth++;
      try {
        const txDataSource = new BunDataSource(this.options);
        txDataSource._isInitialized = true;
        txDataSource.driver = 'mysql';
        txDataSource.db = txDb;
        txDataSource.client = connection;
        txDataSource.mysqlTxDepth = this.mysqlTxDepth;
        for (const [entity, table] of this.tables) {
          txDataSource.registerTable(entity, table);
        }

        try {
          const result = await fn(txDataSource);
          await connection.query(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
          return result;
        } catch (error) {
          try {
            if (nested) {
              await connection.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              await connection.query(`RELEASE SAVEPOINT ${savepoint}`);
            } else {
              await connection.query('ROLLBACK');
            }
          } catch {}
          throw error;
        }
      } finally {
        this.mysqlTxDepth = Math.max(0, this.mysqlTxDepth - 1);
      }
    } finally {
      if (ownsConnection && connection) {
        try { connection.release(); } catch {}
      }
    }
  }

  private async sqliteTransaction<R>(
    fn: (tx: BunDataSource) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R> {
    const client = this.client;
    const nested = this.sqliteTxDepth > 0;
    const savepoint = `orbit_sqlite_sp_${this.sqliteTxDepth}`;

    try {
      client.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN');
    } catch (error) {
      throw new Error(`Failed to start SQLite transaction: ${errorMessage(error)}`);
    }
    this.sqliteTxDepth++;

    let toggledReadOnly = false;
    let readOnlyDepthIncremented = false;

    try {
      if (options?.readOnly) {
        if (this.sqliteReadOnlyDepth === 0) {
          client.exec('PRAGMA query_only = ON');
          toggledReadOnly = true;
        }
        this.sqliteReadOnlyDepth++;
        readOnlyDepthIncremented = true;
      }

      const txDataSource = new BunDataSource(this.options);
      txDataSource._isInitialized = true;
      txDataSource.driver = 'sqlite';
      txDataSource.db = this.db;
      txDataSource.client = client;
      txDataSource.sqliteTxDepth = this.sqliteTxDepth;
      txDataSource.sqliteReadOnlyDepth = this.sqliteReadOnlyDepth;
      for (const [entity, table] of this.tables) {
        txDataSource.registerTable(entity, table);
      }

      try {
        const result = await fn(txDataSource);
        if (toggledReadOnly) {
          client.exec('PRAGMA query_only = OFF');
          toggledReadOnly = false;
        }
        client.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        if (toggledReadOnly) {
          try {
            client.exec('PRAGMA query_only = OFF');
          } catch {}
          toggledReadOnly = false;
        }
        try {
          if (nested) {
            client.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            client.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } else {
            client.exec('ROLLBACK');
          }
        } catch {}
        throw error;
      }
    } finally {
      if (readOnlyDepthIncremented && this.sqliteReadOnlyDepth > 0) {
        this.sqliteReadOnlyDepth--;
      }
      if (toggledReadOnly) {
        try {
          client.exec('PRAGMA query_only = OFF');
        } catch {}
      }
      this.sqliteTxDepth = Math.max(0, this.sqliteTxDepth - 1);
    }
  }

  private async libsqlTransaction<R>(
    fn: (tx: BunDataSource) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R> {
    return this.db.transaction(async (drizzleTx: any) => {
      const rawTx = drizzleTx.session?.tx;
      let readOnlyApplied = false;

      if (options?.readOnly) {
        if (!rawTx || typeof rawTx.execute !== 'function') {
          throw new Error('Read-only transactions are not supported by this libsql driver version');
        }
        await rawTx.execute({ sql: 'PRAGMA query_only = ON', args: [] });
        readOnlyApplied = true;
      }

      try {
        return await fn(this.createTxDataSource(drizzleTx, 'libsql'));
      } finally {
        if (readOnlyApplied) {
          try {
            await rawTx.execute({ sql: 'PRAGMA query_only = OFF', args: [] });
          } catch {}
        }
      }
    });
  }

  private createTxDataSource(drizzleTx: any, driver: DriverType | null): BunDataSource {
    const txDataSource = new BunDataSource(this.options);
    txDataSource._isInitialized = true;
    txDataSource.driver = driver ?? this.driver;
    txDataSource.db = drizzleTx;
    txDataSource.client = this.resolveTxClient(drizzleTx, driver ?? this.driver);
    for (const [entity, table] of this.tables) {
      txDataSource.registerTable(entity, table);
    }
    return txDataSource;
  }

  /** Return the driver connection that belongs to the active transaction, not the root pool. */
  private resolveTxClient(drizzleTx: any, driver: DriverType | null): any {
    if (driver === 'libsql') return drizzleTx.session?.tx ?? this.client;
    if (driver === 'postgres' || driver === 'mysql') return drizzleTx.session?.client ?? this.client;
    return this.client;
  }

  private buildTransactionConfig(options?: TransactionOptions): any {
    if (!options) return undefined;

    const config: any = {};

    if (options.isolationLevel) {
      const levelMap: Record<string, string> = {
        'read uncommitted': 'read uncommitted',
        'read committed': 'read committed',
        'repeatable read': 'repeatable read',
        'serializable': 'serializable',
      };
      config.isolationLevel = levelMap[options.isolationLevel];
    }

    if (options.readOnly) {
      config.accessMode = 'read only';
    }

    return Object.keys(config).length > 0 ? config : undefined;
  }

  async query<T = any>(sql: string, params?: any[]): Promise<T[]> {
    if (!this._isInitialized || !this.db) {
      throw new Error('DataSource is not initialized');
    }

    const driver = this.resolveDriver();

    if (driver === 'mongodb') {
      throw new Error(
        'Raw SQL queries are not supported for MongoDB. Use getClient() or getDatabase() with the native MongoDB driver (for example: await getDatabase().command({ ping: 1 })).',
      );
    }

    if (driver === 'postgres' || driver === 'mysql') {
      if (this.client && typeof this.client.query === 'function') {
        const result = params === undefined
          ? await this.client.query(sql)
          : await this.client.query(sql, params);
        return this.normalizeQueryRows<T>(result);
      }
      if (this.client && typeof this.client.execute === 'function') {
        const result = params === undefined
          ? await this.client.execute(sql)
          : await this.client.execute(sql, params);
        return this.normalizeQueryRows<T>(result);
      }
      if (typeof this.db.execute === 'function') {
        return this.normalizeQueryRows<T>(await this.db.execute(sql, params));
      }
      throw new Error('Raw query not supported for this database type');
    }

    if (driver === 'libsql') {
      // Drizzle's libsql adapter ignores bound value arrays in db.all/run, so use
      // the native client / transaction connection directly.
      if (this.client && typeof this.client.execute === 'function') {
        const result = await this.client.execute({ sql, args: params ?? [] });
        return this.normalizeQueryRows<T>(result);
      }
      if (typeof this.db.execute === 'function') {
        return this.normalizeQueryRows<T>(await this.db.execute(sql, params));
      }
      if (typeof this.db.all === 'function') {
        return this.normalizeQueryRows<T>(await this.db.all(sql, params ?? []));
      }
      throw new Error('Raw query not supported for this database type');
    }

    // SQLite (bun:sqlite) and generic fallbacks.
    if (this.client && typeof this.client.query === 'function') {
      if (typeof this.client.exec === 'function') {
        // bun:sqlite: Statement.all(...params) takes variadic positional binds;
        // passing the params array to Database.query() does not bind them.
        const statement = this.client.query(sql);
        if (statement && typeof statement.all === 'function') {
          return this.normalizeQueryRows<T>(statement.all(...(params ?? [])));
        }
      }
      const result = params === undefined
        ? await this.client.query(sql)
        : await this.client.query(sql, params);
      if (result && typeof result.all === 'function' && typeof result.rows === 'undefined') {
        return this.normalizeQueryRows<T>(result.all(...(params ?? [])));
      }
      return this.normalizeQueryRows<T>(result);
    }
    if (typeof this.db.execute === 'function') {
      return this.normalizeQueryRows<T>(await this.db.execute(sql, params));
    }
    if (typeof this.db.all === 'function') {
      return this.normalizeQueryRows<T>(await this.db.all(sql, params ?? []));
    }

    throw new Error('Raw query not supported for this database type');
  }

  /** Normalize the many driver result shapes to a plain row array. */
  private normalizeQueryRows<T>(result: any): T[] {
    if (result === null || result === undefined) return [];
    if (Array.isArray(result)) {
      // mysql2 SELECT tuple: [rows, fields]
      if (result.length > 0 && Array.isArray(result[0])) {
        if (result.length === 1 || result[1] === null || result[1] === undefined || Array.isArray(result[1])) {
          return result[0] as T[];
        }
      }
      // mysql2 DML tuple: [ResultSetHeader, fields] -> no returned rows
      if (
        result.length > 0 &&
        result[0] &&
        typeof result[0] === 'object' &&
        !Array.isArray(result[0]) &&
        'affectedRows' in result[0]
      ) {
        return [];
      }
      return result as T[];
    }
    if (typeof result === 'object' && result.rows !== undefined) {
      if (Array.isArray(result.rows)) return result.rows as T[];
      if (result.rows === null) return [];
      if (typeof result.rows?.[Symbol.iterator] === 'function') {
        return Array.from(result.rows) as T[];
      }
    }
    if (typeof result === 'object' && 'affectedRows' in result) return [];
    if (typeof result[Symbol.iterator] === 'function' && typeof result.all === 'function') {
      return Array.from(result) as T[];
    }
    return result as T[];
  }

  private resolveDriver(): DriverType | null {
    if (this.driver) return this.driver;
    if (!this.db) return null;

    const dialect = this.db?.dialect?.constructor?.name;
    if (dialect === 'PgDialect') return 'postgres';
    if (dialect === 'MySqlDialect') return 'mysql';
    if (dialect === 'SQLiteSyncDialect') return 'sqlite';
    if (dialect === 'SQLiteAsyncDialect') return 'libsql';
    if (this.client && typeof this.client.db === 'function' && typeof this.client.connect === 'function') {
      return 'mongodb';
    }
    return null;
  }

  private async closeQuietly(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.db = null;
    if (!client) return;
    try {
      if (typeof client.end === 'function') {
        await client.end();
      } else if (typeof client.close === 'function') {
        await client.close();
      }
    } catch {}
  }

  /** Drizzle database handle for SQL drivers; null for MongoDB (no Drizzle adapter). */
  getDrizzle(): any {
    if (this.resolveDriver() === 'mongodb') return null;
    return this.db;
  }

  /** Native database handle: Drizzle database for SQL drivers, MongoDB Db for MongoDB. */
  getDatabase(): any {
    return this.db;
  }

  getClient(): any {
    return this.client;
  }
}

export function createDataSource(options: DatabaseModuleOptions): BunDataSource {
  return new BunDataSource(options);
}
