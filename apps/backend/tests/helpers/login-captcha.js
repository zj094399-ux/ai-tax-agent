export async function withLoginCaptcha(baseUrl, credentials) {
  const response = await fetch(`${baseUrl}/api/auth/captcha`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`captcha request failed with status ${response.status}`);
  const challenge = await response.json();
  const captchaCode = readCaptchaCode(challenge.image);
  if (!challenge.captchaId || !/^\d{4}$/.test(captchaCode)) {
    throw new Error('captcha response is invalid');
  }
  return {
    ...credentials,
    captchaId: challenge.captchaId,
    captchaCode
  };
}

export function readCaptchaCode(image) {
  const svg = Buffer.from(String(image || '').split(',')[1] || '', 'base64').toString('utf8');
  const pathToSegment = new Map([
    ['M3 1H15L17 3L15 5H3L1 3Z', 'a'],
    ['M15 4L17 6V15L15 17L13 15V6Z', 'b'],
    ['M15 18L17 20V29L15 31L13 29V20Z', 'c'],
    ['M3 30H15L17 32L15 34H3L1 32Z', 'd'],
    ['M1 18L3 20V29L1 31L-1 29V20Z', 'e'],
    ['M1 4L3 6V15L1 17L-1 15V6Z', 'f'],
    ['M3 15H15L17 17L15 19H3L1 17Z', 'g']
  ]);
  const signatureToDigit = new Map([
    ['abcdef', '0'], ['bc', '1'], ['abdeg', '2'], ['abcdg', '3'], ['bcfg', '4'],
    ['acdfg', '5'], ['acdefg', '6'], ['abc', '7'], ['abcdefg', '8'], ['abcdfg', '9']
  ]);
  return [...svg.matchAll(/<g class="captcha-glyph"[^>]*>(.*?)<\/g>/g)]
    .map((glyph) => {
      const signature = [...glyph[1].matchAll(/<path d="([^"]+)"\/>/g)]
        .map((pathMatch) => pathToSegment.get(pathMatch[1]))
        .sort()
        .join('');
      return signatureToDigit.get(signature) || '';
    })
    .join('');
}
