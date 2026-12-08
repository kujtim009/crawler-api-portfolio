const { randomBytes } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const secret = () => randomBytes(32).toString('hex');
const databasePassword = secret();
const root = path.join(__dirname, '..');
const generated = {
  API_KEYS: secret(),
  DASHBOARD_PASS: secret(),
  DASHBOARD_SECRET: secret(),
  POSTGRES_PASSWORD: databasePassword,
  DATABASE_URL: 'postgresql://crawler:' + databasePassword + '@127.0.0.1:15432/crawler',
};
const template = readFileSync(path.join(root, '.env.example'), 'utf8');
const settings = template.replace(/^([A-Z][A-Z0-9_]*)=.*$/gm, (line, key) =>
  Object.hasOwn(generated, key) ? key + '=' + generated[key] : line
);

try {
  writeFileSync(path.join(root, '.env'), settings, { flag: 'wx', mode: 0o600 });
  console.log('Created .env with unique local credentials. Use DASHBOARD_USER and DASHBOARD_PASS to sign in.');
} catch (error) {
  if (error.code === 'EEXIST') {
    console.error('An .env file already exists. Use the settings in that file.');
    process.exitCode = 1;
  } else {
    throw error;
  }
}
