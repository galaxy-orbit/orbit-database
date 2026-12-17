// Optional runtime drivers. These are resolved at runtime via dynamic
// import() and surfaced with a helpful error when not installed.
// `pg`, `mysql2`, `@libsql/client` and `mongodb` are installed as devDependencies
// so their real type definitions are used; `postgres` is an optional fallback.
declare module 'postgres';
