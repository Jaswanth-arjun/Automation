import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JOB_HOST_DELAY_MS = '0';
const { isPathAllowed } = await import('../lib/job-feed/http.js');

function robotsFetcher(robotsByHost, status = 200) {
  return async (url) => {
    const parsed = new URL(String(url));
    const body = robotsByHost[parsed.hostname] ?? '';
    return {
      ok: status >= 200 && status < 300,
      status,
      url: String(url),
      headers: { get: () => 'text/plain' },
      text: async () => body,
    };
  };
}

test('robots.txt Allow rule overrides a broader Disallow (Zoho/Freshteam/Keka pattern)', async () => {
  const fetchImpl = robotsFetcher({
    'allow-rules.test': 'User-agent: *\nDisallow: /\nAllow: /careers\nAllow: /jobs\nAllow: /jobs/*\n',
  });
  assert.equal(await isPathAllowed('https://allow-rules.test/careers', { fetchImpl }), true);
  assert.equal(await isPathAllowed('https://allow-rules.test/careers/openings', { fetchImpl }), true);
  assert.equal(await isPathAllowed('https://allow-rules.test/jobs/Careers', { fetchImpl }), true);
  assert.equal(await isPathAllowed('https://allow-rules.test/recruit/private', { fetchImpl }), false);
  assert.equal(await isPathAllowed('https://allow-rules.test/', { fetchImpl }), false);
});

test('robots.txt longest matching rule wins and Allow wins ties', async () => {
  const fetchImpl = robotsFetcher({
    'longest-rules.test': [
      'User-agent: *',
      'Disallow: /jobs',
      'Allow: /jobs/public',
      'Disallow: /tie',
      'Allow: /tie',
    ].join('\n'),
  });
  assert.equal(await isPathAllowed('https://longest-rules.test/jobs/public/123', { fetchImpl }), true);
  assert.equal(await isPathAllowed('https://longest-rules.test/jobs/private/123', { fetchImpl }), false);
  assert.equal(await isPathAllowed('https://longest-rules.test/tie/page', { fetchImpl }), true);
});

test('robots.txt supports wildcard and end-anchor rules', async () => {
  const fetchImpl = robotsFetcher({
    'wildcard-rules.test': 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /search?\n',
  });
  assert.equal(await isPathAllowed('https://wildcard-rules.test/docs/report.pdf', { fetchImpl }), false);
  assert.equal(await isPathAllowed('https://wildcard-rules.test/docs/report.pdf?download=1', { fetchImpl }), true);
  assert.equal(await isPathAllowed('https://wildcard-rules.test/search?q=1', { fetchImpl }), false);
  assert.equal(await isPathAllowed('https://wildcard-rules.test/careers', { fetchImpl }), true);
});

test('robots.txt prefers our named group over the wildcard group and allows when missing', async () => {
  const fetchImpl = robotsFetcher({
    'named-group.test': 'User-agent: *\nDisallow: /\n\nUser-agent: HamzoohJobFeed\nAllow: /\n',
  });
  assert.equal(await isPathAllowed('https://named-group.test/anything', { fetchImpl }), true);

  const missing = async () => ({
    ok: false,
    status: 404,
    url: '',
    headers: { get: () => '' },
    text: async () => '',
  });
  assert.equal(await isPathAllowed('https://no-robots.test/careers', { fetchImpl: missing }), true);
});
