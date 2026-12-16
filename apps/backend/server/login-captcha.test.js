import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginCaptchaService } from './security/login-captcha.js';

test('login captcha is four digits, omits plaintext and can be verified once', () => {
  const fixture = createFixture();
  const challenge = fixture.service.issue();

  assert.equal(challenge.captchaId, 'captcha-1');
  assert.equal(challenge.expiresInSeconds, 120);
  assert.match(challenge.image, /^data:image\/svg\+xml;base64,/);
  assert.equal('captchaCode' in challenge, false);
  assert.equal('code' in challenge, false);
  const svg = Buffer.from(challenge.image.split(',')[1], 'base64').toString('utf8');
  assert.doesNotMatch(svg, /<text\b/);
  assert.doesNotMatch(svg, />\d<\//);
  assert.equal(fixture.service.verify(challenge.captchaId, '1234'), true);
  assert.equal(fixture.service.verify(challenge.captchaId, '1234'), false);
});

test('wrong login captcha consumes the challenge', () => {
  const fixture = createFixture();
  const challenge = fixture.service.issue();

  assert.equal(fixture.service.verify(challenge.captchaId, '9999'), false);
  assert.equal(fixture.service.verify(challenge.captchaId, '1234'), false);
});

test('expired login captcha is rejected', () => {
  const fixture = createFixture();
  const challenge = fixture.service.issue();
  fixture.advance(120_001);

  assert.equal(fixture.service.verify(challenge.captchaId, '1234'), false);
});

test('login captcha store evicts the oldest challenge at its limit', () => {
  const fixture = createFixture({ maxEntries: 2 });
  const first = fixture.service.issue();
  const second = fixture.service.issue();
  const third = fixture.service.issue();

  assert.equal(fixture.service.verify(first.captchaId, '1234'), false);
  assert.equal(fixture.service.verify(second.captchaId, '1234'), true);
  assert.equal(fixture.service.verify(third.captchaId, '1234'), true);
});

function createFixture(options = {}) {
  let timestamp = 1_700_000_000_000;
  let digitIndex = 0;
  let captchaIndex = 0;
  const service = createLoginCaptchaService({
    now: () => timestamp,
    randomInt: () => [1, 2, 3, 4][digitIndex++ % 4],
    randomUUID: () => `captcha-${++captchaIndex}`,
    randomBytes: (size) => Buffer.alloc(size, 7),
    maxEntries: options.maxEntries
  });
  return {
    service,
    advance(milliseconds) {
      timestamp += milliseconds;
    }
  };
}
