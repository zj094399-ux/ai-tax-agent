import crypto from 'node:crypto';

const passwordIterations = 210000;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.pbkdf2Sync(String(password || ''), salt, passwordIterations, 32, 'sha256').toString('hex');
  return `pbkdf2$${passwordIterations}$${salt}$${derived}`;
}

export function verifyPasswordHash(password, storedHash, environment = process.env) {
  const stored = String(storedHash || '');
  if (!stored.startsWith('pbkdf2$')) return stored === legacyHashPassword(password, environment);
  const [, iterationsText, salt, expected] = stored.split('$');
  const iterations = Number(iterationsText);
  if (!iterations || !salt || !expected) return false;
  const actual = crypto.pbkdf2Sync(String(password || ''), salt, iterations, 32, 'sha256');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
}

export async function verifyPasswordHashAsync(password, storedHash, environment = process.env) {
  const stored = String(storedHash || '');
  if (!stored.startsWith('pbkdf2$')) return stored === legacyHashPassword(password, environment);
  const [, iterationsText, salt, expected] = stored.split('$');
  const iterations = Number(iterationsText);
  if (!iterations || !salt || !expected) return false;
  const actual = await new Promise((resolve, reject) => {
    crypto.pbkdf2(String(password || ''), salt, iterations, 32, 'sha256', (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
}

export function hashAuthToken(token, secret) {
  if (!secret) throw new Error('TOKEN_SECRET_REQUIRED');
  return crypto.createHmac('sha256', secret).update(String(token || '')).digest('hex');
}

function legacyHashPassword(password, environment) {
  const salt = environment.AUTH_PASSWORD_SALT || 'ai-tax-employee-local-salt-v2';
  return crypto.createHash('sha256').update(`${salt}:${String(password || '')}`).digest('hex');
}
