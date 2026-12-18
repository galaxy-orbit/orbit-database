import 'reflect-metadata';
import { METADATA_KEYS } from '@galaxy-stack/orbit-core';

export const ENTITY_METADATA = 'database:entity';
export const COLUMN_METADATA = 'database:columns';
export const PRIMARY_KEY_METADATA = 'database:primaryKey';
export const REPOSITORY_METADATA = 'database:repository';

export interface EntityOptions {
  name?: string;
}

export interface ColumnOptions {
  name?: string;
  type?: string;
  nullable?: boolean;
  unique?: boolean;
  default?: any;
  primary?: boolean;
}

export function Entity(options?: EntityOptions | string): ClassDecorator {
  return (target) => {
    const tableName = typeof options === 'string' 
      ? options 
      : options?.name || target.name.toLowerCase() + 's';
    
    Reflect.defineMetadata(ENTITY_METADATA, { 
      name: target.name,
      tableName 
    }, target);
  };
}

export function Column(options?: ColumnOptions): PropertyDecorator {
  return (target, propertyKey) => {
    const columns: Map<string, ColumnOptions> = 
      Reflect.getMetadata(COLUMN_METADATA, target.constructor) || new Map();
    
    const type = Reflect.getMetadata('design:type', target, propertyKey);
    
    columns.set(String(propertyKey), {
      name: options?.name || String(propertyKey),
      type: options?.type || inferType(type),
      nullable: options?.nullable ?? false,
      unique: options?.unique ?? false,
      default: options?.default,
      primary: options?.primary ?? false,
    });
    
    Reflect.defineMetadata(COLUMN_METADATA, columns, target.constructor);
    
    if (options?.primary) {
      Reflect.defineMetadata(PRIMARY_KEY_METADATA, String(propertyKey), target.constructor);
    }
  };
}

export function PrimaryKey(): PropertyDecorator {
  return (target, propertyKey) => {
    Column({ primary: true })(target, propertyKey);
    Reflect.defineMetadata(PRIMARY_KEY_METADATA, String(propertyKey), target.constructor);
  };
}

export function PrimaryGeneratedColumn(type: 'increment' | 'uuid' = 'increment'): PropertyDecorator {
  return (target, propertyKey) => {
    Column({ 
      primary: true, 
      type: type === 'uuid' ? 'uuid' : 'serial',
      default: type === 'uuid' ? 'gen_random_uuid()' : undefined,
    })(target, propertyKey);
    Reflect.defineMetadata(PRIMARY_KEY_METADATA, String(propertyKey), target.constructor);
  };
}

/** Injection token used by `DatabaseModule.forFeature()` for an entity repository. */
export function getRepositoryToken(entity: any): string {
  return `REPOSITORY_${entity.name}`;
}

/**
 * Inject the repository registered by `DatabaseModule.forFeature([Entity])`.
 *
 * Constructor parameters are wired through the core DI token metadata
 * (`orbit:inject:token`), so `@InjectRepository(User)` resolves the
 * `REPOSITORY_User` provider without an explicit `@Inject()`. When applied to
 * a property (legacy style) the entity is still recorded in
 * `REPOSITORY_METADATA`; property injection needs an explicit constructor
 * parameter or `@Inject(getRepositoryToken(Entity))` in Orbit.
 */
export function InjectRepository(entity: any): ParameterDecorator & PropertyDecorator {
  return ((target: Object, propertyKey: string | symbol | undefined, parameterIndex?: number) => {
    if (typeof parameterIndex === 'number') {
      const existingRepos: Map<number, any> =
        Reflect.getMetadata(REPOSITORY_METADATA, target, propertyKey!) || new Map();
      existingRepos.set(parameterIndex, entity);
      Reflect.defineMetadata(REPOSITORY_METADATA, existingRepos, target, propertyKey!);

      // Core DI: make the constructor parameter resolve to the repository token
      // created by DatabaseModule.forFeature().
      const existingTokens: Record<number, any> =
        Reflect.getMetadata(METADATA_KEYS.INJECT_TOKEN, target) || {};
      existingTokens[parameterIndex] = getRepositoryToken(entity);
      Reflect.defineMetadata(METADATA_KEYS.INJECT_TOKEN, existingTokens, target);
      return;
    }

    // Property decorator: record metadata for compatibility (reflection only).
    const existingRepos: Map<any, any> =
      Reflect.getMetadata(REPOSITORY_METADATA, target, propertyKey!) || new Map();
    existingRepos.set(propertyKey, entity);
    Reflect.defineMetadata(REPOSITORY_METADATA, existingRepos, target, propertyKey!);
  }) as ParameterDecorator & PropertyDecorator;
}

function inferType(type: any): string {
  if (!type) return 'text';
  
  switch (type.name) {
    case 'String': return 'text';
    case 'Number': return 'integer';
    case 'Boolean': return 'boolean';
    case 'Date': return 'timestamp';
    case 'BigInt': return 'bigint';
    default: return 'text';
  }
}
