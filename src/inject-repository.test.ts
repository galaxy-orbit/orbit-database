import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { OrbitFactory, Module, Controller, Get, Injectable } from '@galaxy-stack/orbit-core';
import { DatabaseModule, DATA_SOURCE } from './database.module';
import {
  Entity,
  Column,
  PrimaryKey,
  InjectRepository,
  getRepositoryToken,
  REPOSITORY_METADATA,
} from './decorators/entity.decorators';
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core';

@Entity('repo_users')
class RepoUser {
  @PrimaryKey() id!: number;
  @Column() name!: string;
}

const repoUsers = sqliteTable('repo_users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
});

@Injectable()
class RepoService {
  constructor(@InjectRepository(RepoUser) public readonly repo: any) {}
}

@Controller('repo-users')
class RepoController {
  constructor(private readonly service: RepoService) {}

  @Get()
  async list() {
    return { rows: await this.service.repo.findAll() };
  }
}

@Module({
  imports: [
    DatabaseModule.forRoot({ type: 'sqlite', url: ':memory:' }),
    DatabaseModule.forFeature([RepoUser], new Map<any, any>([[RepoUser, repoUsers]])),
  ],
  controllers: [RepoController],
  providers: [RepoService],
})
class RepoAppModule {}

describe('@InjectRepository DI wiring', () => {
  test('writes the core DI token for the repository provider', () => {
    class Item {}
    class ItemService {
      constructor(@InjectRepository(Item) _repo: any) {}
    }
    // Core reads `orbit:inject:token` (via Reflector.getInjectionToken).
    const tokens = Reflect.getMetadata('orbit:inject:token', ItemService);
    expect(tokens[0]).toBe(getRepositoryToken(Item));
    expect(tokens[0]).toBe('REPOSITORY_Item');
    // Legacy metadata remains for reflection/tests.
    const repos: Map<number, any> = Reflect.getMetadata(REPOSITORY_METADATA, ItemService);
    expect(repos.get(0)).toBe(Item);
  });

  test('OrbitFactory compiles DatabaseModule.forRoot + forFeature of the same class and injects the repository', async () => {
    const app = await OrbitFactory.create(RepoAppModule, { logger: false });
    const container = app.getContainer();
    // Both dynamic modules sharing the DatabaseModule metatype must compile.
    expect((app as any).modules.filter((m: any) => m.name === 'DatabaseModule')).toHaveLength(2);
    expect(container.has(DATA_SOURCE)).toBe(true);
    expect(container.has('REPOSITORY_RepoUser')).toBe(true);

    const ds: any = await container.resolve(DATA_SOURCE);
    ds.getClient().exec('CREATE TABLE repo_users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
    const service = await container.resolve(RepoService);
    await service.repo.create({ name: 'alpha' });

    await app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/repo-users`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ rows: [{ id: 1, name: 'alpha' }] });
    } finally {
      await app.close();
    }
  });
});
