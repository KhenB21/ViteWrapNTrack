// Loads settings for local development from website-version/server/.env.local and .env.
// Both files are read when present; a value already set (by Render, or by .env.local)
// is never overwritten, so .env.local wins over .env.
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

const serverRoot = path.join(__dirname, '..');
const files = ['.env.local', '.env'].map((name) => path.join(serverRoot, name));

function loadEnv() {
  const found = files.filter((file) => fs.existsSync(file));
  found.forEach((file) => dotenv.config({ path: file }));
  if (found.length === 0 && process.env.NODE_ENV !== 'production') {
    console.warn(
      `[Startup] No settings file found. Create ${files[0]} (copy .env.example). ` +
        'On Windows, check the name is not ".env.local.txt".'
    );
  }
  return found;
}

module.exports = loadEnv;
