import crypto from 'node:crypto';

const defaultTtlMs = 120_000;
const defaultMaxEntries = 1_000;
const segmentPaths = Object.freeze({
  a: 'M3 1H15L17 3L15 5H3L1 3Z',
  b: 'M15 4L17 6V15L15 17L13 15V6Z',
  c: 'M15 18L17 20V29L15 31L13 29V20Z',
  d: 'M3 30H15L17 32L15 34H3L1 32Z',
  e: 'M1 18L3 20V29L1 31L-1 29V20Z',
  f: 'M1 4L3 6V15L1 17L-1 15V6Z',
  g: 'M3 15H15L17 17L15 19H3L1 17Z'
});
const digitSegments = Object.freeze({
  0: 'abcdef',
  1: 'bc',
  2: 'abdeg',
  3: 'abcdg',
  4: 'bcfg',
  5: 'acdfg',
  6: 'acdefg',
  7: 'abc',
  8: 'abcdefg',
  9: 'abcdfg'
});

export function createLoginCaptchaService(options = {}) {
  const now = options.now || Date.now;
  const randomInt = options.randomInt || crypto.randomInt;
  const randomUUID = options.randomUUID || crypto.randomUUID;
  const randomBytes = options.randomBytes || crypto.randomBytes;
  const ttlMs = options.ttlMs || defaultTtlMs;
  const maxEntries = options.maxEntries || defaultMaxEntries;
  const challenges = new Map();

  function issue() {
    pruneExpired();
    while (challenges.size >= maxEntries) {
      challenges.delete(challenges.keys().next().value);
    }

    const captchaId = randomUUID();
    const captchaCode = Array.from({ length: 4 }, () => String(randomInt(0, 10))).join('');
    const salt = randomBytes(16).toString('hex');
    const createdAt = now();
    challenges.set(captchaId, {
      salt,
      digest: digestCaptcha(salt, captchaCode),
      expiresAt: createdAt + ttlMs
    });

    return {
      captchaId,
      image: renderCaptchaImage(captchaCode, captchaId),
      expiresInSeconds: Math.ceil(ttlMs / 1_000)
    };
  }

  function verify(captchaId, captchaCode) {
    pruneExpired();
    const id = String(captchaId || '').trim();
    const challenge = challenges.get(id);
    if (!challenge) return false;
    challenges.delete(id);

    const code = String(captchaCode || '').trim();
    if (!/^\d{4}$/.test(code) || challenge.expiresAt <= now()) return false;
    const actual = Buffer.from(digestCaptcha(challenge.salt, code), 'hex');
    const expected = Buffer.from(challenge.digest, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  function pruneExpired() {
    const timestamp = now();
    for (const [captchaId, challenge] of challenges) {
      if (challenge.expiresAt <= timestamp) challenges.delete(captchaId);
    }
  }

  return { issue, verify };
}

function digestCaptcha(salt, captchaCode) {
  return crypto.createHash('sha256').update(`${salt}:${captchaCode}`).digest('hex');
}

function renderCaptchaImage(captchaCode, captchaId) {
  const noise = crypto.createHash('sha256').update(`${captchaId}:${captchaCode}`).digest();
  const glyphs = [...captchaCode].map((digit, index) => {
    const x = 14 + index * 29 + noise[index] % 4;
    const y = 4 + (noise[index + 4] % 5) - 2;
    const rotation = (noise[index + 8] % 13) - 6;
    const paths = [...digitSegments[digit]].map((segment) => `<path d="${segmentPaths[segment]}"/>`).join('');
    return `<g class="captcha-glyph" transform="translate(${x} ${y}) rotate(${rotation} 9 17) scale(0.9)">${paths}</g>`;
  }).join('');
  const lines = [0, 1].map((index) => {
    const offset = index * 4;
    return `<line x1="0" y1="${8 + noise[12 + offset] % 28}" x2="128" y2="${8 + noise[13 + offset] % 28}" />`;
  }).join('');
  const points = Array.from({ length: 12 }, (_, index) => {
    const x = noise[index + 16] % 128;
    const y = noise[(index + 22) % noise.length] % 44;
    const radius = 1 + noise[(index + 27) % noise.length] % 2;
    return `<circle cx="${x}" cy="${y}" r="${radius}" />`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="44" viewBox="0 0 128 44" role="img" aria-label="登录验证码"><rect width="128" height="44" rx="6" fill="#f3f7fc"/><g stroke="#8ba9c7" stroke-width="1" opacity="0.55">${lines}${points}</g><g fill="#17324d">${glyphs}</g></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}
