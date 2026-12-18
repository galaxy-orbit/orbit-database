# @galaxy-stack/orbit-database

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-database.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-database)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-database
```
## Mô tả
Module database cho Orbit: Repository pattern trên Drizzle ORM, transaction decorators, raw query chuẩn hoá theo driver và lifecycle tự đóng pool khi app shutdown.

## Trạng thái driver

| Driver | Package runtime | Repository (Drizzle) | Raw `query(sql, params)` | Transaction | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| PostgreSQL | `pg` (khuyến nghị) hoặc `postgres` | ✅ | ✅ trả `rows[]` | ✅ isolation + readOnly + nested savepoint | `pg` được ưu tiên; `postgres` chỉ dùng khi không cài `pg` |
| MySQL / MariaDB | `mysql2` | ✅ (không dùng RETURNING) | ✅ trả rows; DML trả `[]` | ✅ isolation + readOnly + nested savepoint | `create/update/delete` dùng `insertId` / select-back / `affectedRows` |
| SQLite | `bun:sqlite` (built-in) | ✅ | ✅ (bind tham số kiểu positional) | ✅ BEGIN/COMMIT/ROLLBACK + readOnly + nested savepoint | Drizzle 0.29 không await/rollback async callback nên Orbit tự quản lý transaction |
| LibSQL / Turso | `@libsql/client` | ✅ | ✅ (`client.execute({ sql, args })`) | ✅ commit/rollback + readOnly + nested savepoint | Hỗ trợ local `file:` không cần server; remote dùng `url` + `authToken` |
| MongoDB | `mongodb` | ❌ không dùng Drizzle | ❌ raw SQL không áp dụng | ❌ (cần replica set, dùng native driver) | Chỉ quản lý kết nối: `getClient()`, `getDatabase()`; query/CRUD bằng native driver |

Các driver runtime là optional peer dependencies — chỉ cài driver bạn dùng:

```bash
bun add pg            # PostgreSQL (hoặc: bun add postgres)
bun add mysql2        # MySQL / MariaDB
bun add @libsql/client # LibSQL / Turso
bun add mongodb       # MongoDB
```

> `drizzle-orm` là peer dependency (bắt buộc cho repository/SQL drivers). Package này chỉ khai báo các driver trong `devDependencies` để chạy integration test; ứng dụng tự cài driver tương ứng.

## Cấu hình

### PostgreSQL
```typescript
import { DatabaseModule } from '@galaxy-stack/orbit-database';

@Module({
  imports: [
    DatabaseModule.forRoot({
      type: 'postgres',
      url: 'postgresql://user:pass@localhost:5432/mydb',
      // hoặc host/port/database/username/password
      pool: { max: 10, min: 0, idleTimeoutMs: 30_000, acquireTimeoutMs: 5_000 },
      // ssl: true,
    }),
  ],
})
class AppModule {}
```

### MySQL
```typescript
DatabaseModule.forRoot({
  type: 'mysql',
  host: 'localhost',
  port: 3306,
  database: 'mydb',
  username: 'root',
  password: 'password',
  pool: { max: 10, acquireTimeoutMs: 5_000 },
});
```

### SQLite
```typescript
DatabaseModule.forRoot({
  type: 'sqlite',
  database: './data.db', // hoặc ':memory:', hoặc url: 'file:./data.db'
});
```

### LibSQL / Turso
```typescript
// Local file (không cần server)
DatabaseModule.forRoot({
  type: 'libsql',
  url: 'file:./local.db',
});

// Remote Turso
DatabaseModule.forRoot({
  type: 'libsql',
  url: 'libsql://your-db.turso.io',
  authToken: process.env.TURSO_AUTH_TOKEN,
});
```

### MongoDB (native driver)
```typescript
DatabaseModule.forRoot({
  type: 'mongodb',
  url: 'mongodb://localhost:27017/mydb', // database lấy từ path URL, query params được bỏ qua
  // database: 'mydb', // ưu tiên hơn path URL; mặc định 'app' nếu cả hai trống
});
```

MongoDB **không** dùng Drizzle/Repository pattern. `BunDataSource` chỉ quản lý lifecycle kết nối và expose:

```typescript
const client = dataSource.getClient();          // MongoClient
const db = dataSource.getDatabase();            // native Db (dbName đã resolve)
await db.command({ ping: 1 });
await db.collection('users').insertOne({ name: 'Ada' });

dataSource.getDrizzle(); // null với MongoDB
```

Các API không áp dụng cho MongoDB sẽ ném lỗi rõ ràng thay vì lỗi khó hiểu:
- `query()`: `Raw SQL queries are not supported for MongoDB...`
- `getRepository()`: `MongoDB does not support Drizzle repositories...`
- `transaction()`: `MongoDB transactions are not supported by BunDataSource...` (MongoDB standalone không hỗ trợ multi-document transaction; cần replica set và dùng `ClientSession` trực tiếp qua `getClient()`).

### Async Configuration
```typescript
DatabaseModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    type: 'postgres',
    url: config.get('DATABASE_URL'),
  }),
})
```

### Kết nối & lifecycle
- `initialize()` idempotent và **kiểm tra kết nối ngay** (`SELECT 1` / Mongo `ping`). Host sai, sai credentials hoặc DB không tồn tại sẽ fail lúc khởi động; client dở dang được đóng và `isInitialized` giữ `false`.
- Timeout kết nối mặc định 5s, chỉnh bằng `pool.acquireTimeoutMs` (PG: `connectionTimeoutMillis`, MySQL: `connectTimeout`, Mongo: `serverSelectionTimeoutMS`).
- `BunDataSource` implement `onModuleDestroy()` và `onApplicationShutdown()` nên `OrbitFactory.close()` tự đóng pool/driver. Có thể gọi `await dataSource.destroy()` thủ công; `destroy()` idempotent và xoá cache repository.
- `getClient()` trả client gốc (pg Pool, mysql2 Pool, bun:sqlite Database, LibSQL client, MongoClient). `getDrizzle()` trả Drizzle db (SQL drivers) hoặc `null` (MongoDB). `getDatabase()` trả Drizzle db hoặc Mongo `Db`.
- `buildConnectionUrl()` dùng khi không truyền `url`: mặc định port 5432 (postgres), 3306 (mysql), 27017 (mongodb); username/password được URL-encode; `libsql` mặc định `file:<database>`.

## Repository Pattern

```typescript
import {
  DatabaseModule,
  Entity,
  Column,
  PrimaryGeneratedColumn,
  DATA_SOURCE,
  BunDataSource,
} from '@galaxy-stack/orbit-database';
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core';

@Entity('users')
class User {
  @PrimaryGeneratedColumn('increment')
  id!: number;

  @Column()
  name!: string;

  @Column({ nullable: true })
  email?: string;
}

const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  email: text('email'),
});

@Module({
  imports: [
    DatabaseModule.forRoot({ type: 'sqlite', database: './data.db' }),
    DatabaseModule.forFeature([User], new Map([[User, users]])),
  ],
})
class AppModule {}
```

`forFeature` đăng ký token `REPOSITORY_<EntityName>` và tự gọi `registerTable(entity, drizzleTable)`. Có thể inject repository trực tiếp vào constructor bằng `@InjectRepository(Entity)`:

```typescript
import { Injectable } from '@galaxy-stack/orbit-core';
import { InjectRepository, Repository } from '@galaxy-stack/orbit-database';

@Injectable()
class UserService {
  constructor(@InjectRepository(User) private readonly repo: Repository<User>) {}

  findAll() { return this.repo.findAll(); }
  findOne(id: number) { return this.repo.findOne(id); }
  create(data: Partial<User>) { return this.repo.create(data); }
}
```

`@InjectRepository(Entity)` là decorator cho **tham số constructor**: nó ghi token DI `REPOSITORY_<EntityName>` (helper `getRepositoryToken(Entity)` trả về cùng token) để core resolve provider mà `DatabaseModule.forFeature()` cung cấp. Gắn lên property chỉ ghi `REPOSITORY_METADATA` để reflection, **không** inject — muốn nối property thủ công hãy dùng `@Inject(getRepositoryToken(Entity))`.

Các cách tương đương khác:

```typescript
// Inject token trực tiếp
constructor(@Inject('REPOSITORY_User') private readonly repo: Repository<User>) {}

// Hoặc inject DATA_SOURCE rồi lấy repository
constructor(@Inject(DATA_SOURCE) dataSource: BunDataSource) {
  this.repo = dataSource.getRepository(User);
}
// dataSource.registerTable(User, users); const repo = dataSource.getRepository(User);
```

Sau khi có repository, dùng CRUD:

```typescript
const repo = await container.resolve('REPOSITORY_User');
await repo.findAll();
await repo.findOne(1);               // null nếu không có
await repo.findBy({ name: 'John' }); // AND các field có trong table
await repo.create({ name: 'Jane' });
await repo.update(1, { name: 'Updated' }); // trả row sau update, null nếu không tồn tại
await repo.delete(1);                // true/false
await repo.count({ active: true });
```

Ghi chú CRUD theo driver:
- **PostgreSQL / SQLite / LibSQL**: dùng `INSERT/UPDATE/DELETE ... RETURNING`.
- **MySQL/MariaDB**: Drizzle 0.29 không sinh `RETURNING`. `create()` lấy `insertId` rồi select lại (fallback select theo field, rồi trả entity đã merge id); `update()` thực thi rồi `findOne(id)` (nên update không đổi giá trị vẫn trả row); `delete()` dựa trên `affectedRows`.

## Raw queries

```typescript
const rows = await dataSource.query<{ id: number; name: string }>(
  'SELECT id, name FROM users WHERE name = ?', // PostgreSQL: $1, $2
  ['Ada'],
);
```

Hành vi đã chuẩn hoá:
- Luôn trả về mảng row phẳng (`T[]`), kể cả khi driver trả tuple/Result object (`pg` Result, mysql2 `[rows, fields]`, libsql `{ rows }`).
- DML (`INSERT/UPDATE/DELETE` không có `RETURNING`) trả `[]` trên mọi driver (MySQL `ResultSetHeader` bị loại bỏ; muốn biết số dòng ảnh hưởng hãy dùng repository hoặc client gốc).
- SQLite/LibSQL bind tham số positional bằng `?`; PostgreSQL dùng `$1, $2...`; MySQL dùng `?`.
- Trong `transaction()`, `tx.query()` chạy trên **đúng connection của transaction** (không phải pool), nên thấy dữ liệu chưa commit và rollback cùng transaction.
- Với `pg`, kiểu dữ liệu gốc được giữ nguyên (timestamp → `Date`, `bigint`/`numeric` → string).

## Transaction

```typescript
// Transaction thủ công
const id = await dataSource.transaction(async (tx) => {
  const txRepo = tx.getRepository(User);
  const user = await txRepo.create({ name: 'Jane' });
  await tx.query('INSERT INTO audit (user_id) VALUES (?)', [user.id]);
  return user.id;
}, { isolationLevel: 'serializable', readOnly: false });

// Transaction decorator
import { Transactional } from '@galaxy-stack/orbit-database';

class UserService {
  @Transactional({ isolationLevel: 'repeatable read' })
  async transferMoney(from: number, to: number, amount: number) {
    await this.accountRepo.update(from, { balance: -amount });
    await this.accountRepo.update(to, { balance: +amount });
  }
}
```

| Driver | Commit/rollback | `isolationLevel` | `readOnly` | Nested transaction |
| --- | --- | --- | --- | --- |
| PostgreSQL | ✅ `BEGIN/COMMIT/ROLLBACK` | ✅ | ✅ `accessMode: read only` | ✅ savepoint |
| MySQL | ✅ connection riêng + `START TRANSACTION` | ✅ `SET TRANSACTION ISOLATION LEVEL` | ✅ `START TRANSACTION READ ONLY` | ✅ savepoint |
| SQLite | ✅ `BEGIN/COMMIT/ROLLBACK` | ⚠️ SQLite luôn serializable; tham số được nhận nhưng không đổi được mức isolation | ✅ `PRAGMA query_only = ON` | ✅ savepoint |
| LibSQL | ✅ | ⚠️ SQLite luôn serializable; tham số được nhận nhưng không đổi được mức isolation | ✅ `PRAGMA query_only = ON` | ✅ savepoint |
| MongoDB | ❌ ném lỗi rõ ràng | — | — | — |

- Lỗi trong callback → rollback rồi rethrow đúng lỗi gốc. Transaction lồng nhau dùng `SAVEPOINT`; nested rollback chỉ huỷ phần trong savepoint.
- Lưu ý MySQL: Drizzle 0.29 xây SQL `SET TRANSACTION` / `START TRANSACTION READ ONLY` không hợp lệ, nên Orbit tự quản lý transaction MySQL trên một connection lấy từ pool (`getConnection()` / `release()`). Transaction MySQL lồng nhau dùng savepoint; không hỗ trợ `readOnly` cho transaction lồng (MySQL không đổi được chế độ read-only giữa transaction) — sẽ ném lỗi rõ ràng.
- Lưu ý SQLite/LibSQL: `isolationLevel` không có tác dụng (SQLite chỉ có serializable); `readOnly` được enforce bằng `PRAGMA query_only`.
- `@Transactional()` cần service có property `dataSource` (hoặc `_dataSource`); decorator tạm thời thay bằng tx trong lúc chạy và khôi phục ở `finally`.

## Live integration tests

`src/datasource/datasource-live.test.ts` chạy với driver thật. Mặc định các suite cần server **skip sạch** nếu không có biến môi trường; SQLite local file và LibSQL local `file:` luôn chạy (không cần server).

```bash
# Chạy mặc định (unit + SQLite + LibSQL local; PG/MySQL/Mongo skip)
cd packages && bun test packages/database/src

# Bật toàn bộ service local (PG 55432, MySQL 33306, Mongo 27017 - đúng cổng môi trường dev)
ORBIT_TEST_LIVE_DB=1 bun test packages/database/src/datasource/datasource-live.test.ts

# Hoặc chỉ định URL thủ công
ORBIT_TEST_PG_URL=postgres://orbit@127.0.0.1:55432/orbit_test \
ORBIT_TEST_MYSQL_URL=mysql://root@127.0.0.1:33306/orbit_test \
ORBIT_TEST_MONGO_URL=mongodb://127.0.0.1:27017 \
ORBIT_TEST_MONGO_DB=orbit_test \
bun test packages/database/src/datasource/datasource-live.test.ts

# LibSQL remote (tùy chọn; nếu không đặt sẽ test local file)
ORBIT_TEST_LIBSQL_URL=libsql://your-db.turso.io ORBIT_TEST_LIBSQL_AUTH_TOKEN=... \
bun test packages/database/src/datasource/datasource-live.test.ts
```

| Biến môi trường | Ý nghĩa |
| --- | --- |
| `ORBIT_TEST_LIVE_DB=1` | Bật default URL cho PG/MySQL/Mongo của môi trường dev local (xem bảng dưới) |
| `ORBIT_TEST_PG_URL` | PostgreSQL URL; nếu không đặt và `ORBIT_TEST_LIVE_DB` không bật → skip |
| `ORBIT_TEST_MYSQL_URL` | MySQL URL; tương tự |
| `ORBIT_TEST_MONGO_URL` | MongoDB URL; tương tự |
| `ORBIT_TEST_MONGO_DB` | Database name cho MongoDB (mặc định `orbit_test`) |
| `ORBIT_TEST_LIBSQL_URL` | LibSQL/Turso URL; bỏ trống → dùng file local tạm |
| `ORBIT_TEST_LIBSQL_AUTH_TOKEN` | Auth token cho LibSQL remote |

Default khi `ORBIT_TEST_LIVE_DB=1`: `postgres://orbit@127.0.0.1:55432/orbit_test`, `mysql://root@127.0.0.1:33306/orbit_test`, `mongodb://127.0.0.1:27017`.

Cơ chế hoạt động:
- Mỗi driver được **probe với timeout ngắn** trước khi đăng ký test; service không chạy → test skip thay vì fail.
- Tên table/collection là duy nhất mỗi lần chạy (`orbit_live_<driver>_users_<timestamp>_<pid>_<random>`), được tạo trong `beforeAll` và drop trong `afterAll`; file SQLite/LibSQL tạm bị xoá sau khi chạy.
- Mỗi SQL driver kiểm tra: initialize/isInitialized + handles, raw query có/không tham số + normalization + DML, CRUD qua `DatabaseModule.forFeature` (create/findOne/findAll/findBy/update/delete/count), commit + rollback + isolation + nested savepoint + readOnly, destroy đóng client thật.
- MongoDB kiểm tra: lifecycle/ping qua `getDatabase()`/`getClient()`, CRUD collection bằng native driver, parse tên DB từ URL (path, query string, fallback `app`), lifecycle hooks đóng client, và thông báo lỗi rõ ràng cho các API không hỗ trợ.

Hiện trạng đã verify live: PostgreSQL 17, MySQL 9.6, MongoDB (standalone), SQLite local, LibSQL local `file:`. Chạy `ORBIT_TEST_LIVE_DB=1 bun test packages/database/src/datasource/datasource-live.test.ts` cho kết quả **33 pass / 0 fail / 298 expect** (gồm cả SQLite + LibSQL local). `postgres` (postgres.js fallback) chưa được cài trong môi trường test; nhánh fallback chỉ chạy khi `pg` không có.

## Luồng hoạt động

```
Controller → Service → Repository (Drizzle) → Database Driver → Database
                ↓
        @Transactional (nếu có)
                ↓
        dataSource.transaction() → connection riêng (tx.query + tx.getRepository)
                ↓
        OrbitFactory.close() → onApplicationShutdown → onModuleDestroy → destroy()
```

## Giới hạn còn lại

- **MongoDB**: không có repository/Drizzle/raw SQL/transaction trong `BunDataSource` (native driver được expose qua `getClient()`/`getDatabase()`). Các lỗi được ném rõ ràng; xem mục MongoDB ở trên.
- **MySQL**: không hỗ trợ `RETURNING`; `create()` cần `insertId` hoặc select-back được (nếu bảng không có auto-increment và entity không truyền PK, fallback trả entity merge insertId nếu có); `update()` tốn thêm 1 SELECT để trả row.
- **SQLite/LibSQL**: `isolationLevel` bị bỏ qua (SQLite luôn serializable); `readOnly` dùng `PRAGMA query_only`, không phải isolation level.
- **PostgreSQL**: `pg` trả `bigint`/`numeric` dạng string (hành vi mặc định của `pg`); cần parse thủ công nếu muốn number.
- **Raw query DML**: trả `[]` trên mọi driver; không trả số dòng bị ảnh hưởng/insert id (dùng repository hoặc `getClient()` nếu cần).
- **LibSQL remote**: chưa test với Turso thật; chỉ verify local `file:` và `authToken` được truyền vào client.
