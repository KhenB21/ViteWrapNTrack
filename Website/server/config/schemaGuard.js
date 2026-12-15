// The new database's tables are created only by `pnpm db:setup` (db/schema/*.sql).
// Older route and start-up code still contains "create/alter table if missing"
// steps written for the old database. Run against the new database they would add
// old tables and columns, so the app skips every schema-changing statement here.
// db/setup.js sets WNT_ALLOW_SCHEMA_CHANGES=1 for itself.
const SCHEMA_CHANGE = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(CREATE|ALTER|DROP|COMMENT\s+ON|DO\s+\$)/i;

const skipped = { rows: [], rowCount: 0, command: 'SKIPPED', fields: [] };

function statementText(arg) {
  if (typeof arg === 'string') return arg;
  if (arg && typeof arg.text === 'string') return arg.text;
  return '';
}

function guardQuery(target) {
  const original = target.query.bind(target);
  target.query = (...args) => {
    if (process.env.WNT_ALLOW_SCHEMA_CHANGES !== '1' && SCHEMA_CHANGE.test(statementText(args[0]))) {
      const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
      if (process.env.NODE_ENV !== 'production') {
        console.warn('[schema-guard] Skipped a schema change from app code:', statementText(args[0]).trim().split('\n')[0].slice(0, 80));
      }
      if (callback) { process.nextTick(() => callback(null, skipped)); return undefined; }
      return Promise.resolve(skipped);
    }
    return original(...args);
  };
}

module.exports = function installSchemaGuard(pool) {
  guardQuery(pool);
  pool.on('connect', (client) => guardQuery(client));
  return pool;
};
