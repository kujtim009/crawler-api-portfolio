import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'dotenv';

const root = path.join(__dirname, '..');
const template = parse(readFileSync(path.join(root, '.env.example')));

describe('local environment template', () => {
  it('covers all the API and worker settings, including queue limits', () => {
    const files = readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.ts'))
      .map(name => path.join('src', name));
    const required = new Set(['POSTGRES_PASSWORD']);
    for (const file of files) {
      const text = readFileSync(path.join(root, file), 'utf8');
      for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)|\blimit\('([A-Z][A-Z0-9_]*)'/g)) {
        required.add(match[1] || match[2]);
      }
    }
    expect([...required].filter(name => !(name in template))).toEqual([]);
    for (const name of ['API_KEYS', 'DASHBOARD_PASS', 'DASHBOARD_SECRET', 'POSTGRES_PASSWORD', 'DECODO_PWD']) {
      expect(template[name]).toBe('');
    }
  });

  it('generates matching credentials and preserves a previous local setup', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'crawler-local-setup-'));
    try {
      const init = path.join(tmp, 'scripts', 'init-local.cjs');
      mkdirSync(path.dirname(init));
      cpSync(path.join(root, '.env.example'), path.join(tmp, '.env.example'));
      cpSync(path.join(root, 'scripts', 'init-local.cjs'), init);
      execFileSync(process.execPath, [init], { cwd: tmp });
      const contents = readFileSync(path.join(tmp, '.env'), 'utf8');
      const values = parse(contents);
      expect(Object.keys(values)).toEqual(Object.keys(template));
      const generated = [values.API_KEYS, values.DASHBOARD_PASS, values.DASHBOARD_SECRET, values.POSTGRES_PASSWORD];
      expect(new Set(generated).size).toBe(4);
      for (const secret of generated) expect(secret).toMatch(/^[a-f0-9]{64}$/);
      expect(new URL(values.DATABASE_URL).password).toBe(values.POSTGRES_PASSWORD);
      expect(new URL(values.DATABASE_URL).port).toBe('15432');
      expect(spawnSync(process.execPath, [init], { cwd: tmp }).status).toBe(1);
      expect(readFileSync(path.join(tmp, '.env'), 'utf8')).toBe(contents);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
