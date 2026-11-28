// CI / deployment contract: Vercel is the only deploy target, GitHub Actions only verifies, and the living architecture guide stays
// short and truthful. Text-based on purpose (no YAML parser in the dependencies).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

describe('GitHub Actions: ci.yml', () => {
  const ci = () => read('.github/workflows/ci.yml');

  it('replaces the Pages deploy workflow and keeps no other workflow', () => {
    expect(exists('.github/workflows/deploy.yml')).toBe(false);
    expect(exists('.github/workflows/ci.yml')).toBe(true);
    expect(fs.readdirSync(path.join(ROOT, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f))).toEqual(['ci.yml']);
  });

  it('runs on push to main, pull requests to main and manual dispatch', () => {
    const y = ci();
    expect(y).toMatch(/push:\s*\n\s+branches:\s*\[main\]/);
    expect(y).toMatch(/pull_request:\s*\n\s+branches:\s*\[main\]/);
    expect(y).toMatch(/workflow_dispatch:/);
  });

  it('uses Node 20 with the npm cache and cancels superseded runs', () => {
    const y = ci();
    expect(y).toMatch(/node-version:\s*20\b/);
    expect(y).toMatch(/cache:\s*npm\b/);
    expect(y).toMatch(/concurrency:[\s\S]*cancel-in-progress:\s*true/);
  });

  it('verifies in order: npm ci, npm test, npm run build', () => {
    const y = ci();
    const at = (cmd) => y.indexOf(`run: ${cmd}`);
    expect(at('npm ci')).toBeGreaterThan(-1);
    expect(at('npm test')).toBeGreaterThan(at('npm ci'));
    expect(at('npm run build')).toBeGreaterThan(at('npm test'));
  });

  it('never deploys to GitHub Pages and only asks for read access', () => {
    const y = ci();
    expect(y).not.toMatch(/deploy-pages|upload-pages-artifact|configure-pages|github-pages|pages:\s*write|id-token/);
    expect(y).toMatch(/permissions:\s*\n\s+contents:\s*read/);
  });
});

describe('Vercel is the single deploy target', () => {
  it('keeps vercel.json and drops the Netlify config', () => {
    const v = JSON.parse(read('vercel.json'));
    expect(v.framework).toBe('vite');
    expect(v.buildCommand).toBe('npm run build');
    expect(v.outputDirectory).toBe('dist');
    expect(exists('netlify.toml')).toBe(false);
  });
});

describe('CUBRAX_contexto_arquitectura.md (living guide)', () => {
  const FILE = 'CUBRAX_contexto_arquitectura.md';

  it('stays concise: 150-250 lines and under 15 KB', () => {
    const lines = read(FILE).split('\n').length;
    expect(lines).toBeGreaterThanOrEqual(150);
    expect(lines).toBeLessThanOrEqual(250);
    expect(fs.statSync(path.join(ROOT, FILE)).size).toBeLessThan(15 * 1024);
  });

  it('only cites files that exist', () => {
    const cited = new Set([...read(FILE).matchAll(/`((?:src|tests|plugins|security|scripts|\.github)\/[^`\s]+|vite\.config\.js|tailwind\.config\.js|vercel\.json|package\.json)`/g)].map((m) => m[1]));
    const concrete = [...cited].filter((p) => !/[*<>{}]/.test(p));
    expect(concrete.length).toBeGreaterThan(30);
    const missing = concrete.filter((p) => !exists(p.replace(/\/$/, '')));
    expect(missing).toEqual([]);
  });

  it('states the facts that must not drift', () => {
    const doc = read(FILE);
    const deps = Object.keys(JSON.parse(read('package.json')).dependencies);
    expect(deps).toHaveLength(3); // the doc says "3 dependencias de producción"
    expect(doc).toMatch(/3 dependencias de producción/);
    for (const d of deps) expect(doc).toContain(`\`${d}\``);
    expect(doc).toMatch(/Vercel es el único destino/);
    expect(doc).not.toMatch(/ProjectView\.jsx|TrafficLight\.jsx/); // components that no longer exist
  });
});
