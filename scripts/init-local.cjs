const { randomBytes } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const path = require('node:path');

const secret = () => randomBytes(32).toString('hex');
const databasePassword = secret();
const settings = [
  'HOST=127.0.0.1',
  'PORT=3000',
  'DASHBOARD_USER=operator',
  'DASHBOARD_PASS=' + secret(),
  'DASHBOARD_SECRET=' + secret(),
  'API_KEYS=' + secret(),
  'POSTGRES_PASSWORD=' + databasePassword,
  'DATABASE_URL=postgresql://crawler:' + databasePassword + '@127.0.0.1:15432/crawler',
  '',
].join('\n');

try {
  writeFileSync(path.join(__dirname, '..', '.env'), settings, { flag: 'wx', mode: 0o600 });
  console.log('Created .env with unique local credentials. Use DASHBOARD_USER and DASHBOARD_PASS to sign in.');
} catch (error) {
  if (error.code === 'EEXIST') {
    console.error('An .env file already exists. Use the settings in that file.');
    process.exitCode = 1;
  } else {
    throw error;
  }
}
