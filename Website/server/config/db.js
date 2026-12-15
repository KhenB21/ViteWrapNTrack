const { Pool, types } = require("pg");

// New tables use bigint ids. Return them (and COUNT/SUM of integers) as numbers, like the old
// integer ids, so the web app keeps comparing ids the same way. Safe below 2^53.
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
const path = require("path");
const fs = require("fs");

// Settings from .env.local / .env (see config/env.js)
require("./env")();

// Adaptive SSL: explicit DB_SSL=true enables; also auto-enable for DigitalOcean managed PG hostname or port 25060
let useSsl = (process.env.DB_SSL || "").toLowerCase() === "true";
const host = process.env.DB_HOST || "";
const port = process.env.DB_PORT ? Number(process.env.DB_PORT) : 5432;

// Force SSL for DigitalOcean managed databases
if (/\.ondigitalocean\.com$/i.test(host) || port === 25060) {
  console.log("[DB] Auto-enabling SSL for DigitalOcean managed database");
  useSsl = true;
}

// Force disable SSL for localhost development
if (host === "localhost" || host === "127.0.0.1") {
  console.log("[DB] Auto-disabling SSL for localhost development");
  useSsl = false;
}

// Pool configuration
const pool = new Pool({
  user: process.env.DB_USER,
  host,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port,
  ssl: useSsl
    ? {
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined, // allow self-signed certs if needed
      }
    : false,
  application_name: "wrap-n-track-server",
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  max: 20,
});

console.log("[DB] SSL configuration:", {
  useSsl,
  host,
  port,
  dbSsl: process.env.DB_SSL,
  isLocalhost: host === "localhost" || host === "127.0.0.1",
  isDigitalOcean: /\.ondigitalocean\.com$/i.test(host) || port === 25060,
});

if (!useSsl) {
  console.log("[DB] SSL disabled.");
} else {
  console.log("[DB] SSL enabled.");
}

require("./schemaGuard")(pool);

module.exports = pool;
