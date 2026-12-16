import { spawnSync } from 'node:child_process';

const npmArgs = ['ci', ...process.argv.slice(2)];

for (let attempt = 1; attempt <= 3; attempt += 1) {
  const result = spawnSync('npm', npmArgs, {
    stdio: 'inherit',
    timeout: 300_000,
    killSignal: 'SIGTERM'
  });

  if (result.status === 0) {
    process.exit(0);
  }

  if (attempt < 3) {
    const delayMs = attempt * 10_000;
    console.error(`npm ci attempt ${attempt} failed; retrying in ${delayMs / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

console.error('NPM_CI_RETRY_EXHAUSTED');
process.exit(1);
