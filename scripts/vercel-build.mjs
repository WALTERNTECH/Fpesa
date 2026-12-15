import { execSync } from 'node:child_process';
import { cpSync, rmSync, mkdirSync, existsSync } from 'node:fs';

/**
 * Builds whichever half of the platform this Vercel project is.
 *
 * One repository feeds two deployments and Vercel reads one vercel.json, so
 * the thing that differs between them cannot live in that file. APP_MODE picks
 * the bundle and the output lands in a fixed directory, which lets both
 * projects share a single build configuration.
 *
 * The important part is what is NOT built: a console deployment never
 * contains the trader bundle and a trader deployment never contains the
 * console's. Each mode serves exactly one bundle, and the half that can read
 * the live seed should not be sitting in the same deployment as the half that
 * takes deposits.
 */

const mode = process.env.APP_MODE === 'admin' ? 'admin' : 'trader';
const client = mode === 'admin' ? 'client-admin' : 'client';

const run = (cmd) => {
  console.log('> ' + cmd);
  execSync(cmd, { stdio: 'inherit' });
};

console.log('[build] APP_MODE=' + mode + ' -> building ' + client);

// --include=dev is required: Vercel sets NODE_ENV=production for the build,
// which makes npm skip devDependencies — and TypeScript, Vite and the React
// type packages all live there.
run('npm --prefix server install --include=dev');
run('npm --prefix ' + client + ' install --include=dev');
run('npm --prefix ' + client + ' run build');
run('npm --prefix server run build');

const from = client + '/dist';
if (!existsSync(from)) {
  console.error('[build] ' + from + ' was not produced; refusing to deploy an empty site.');
  process.exit(1);
}

rmSync('public', { recursive: true, force: true });
mkdirSync('public', { recursive: true });
cpSync(from, 'public', { recursive: true });
console.log('[build] ' + from + ' -> public');
