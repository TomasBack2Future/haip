import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('passes the session and booking operation only to the hotel agent API', () => {
  const config = readFileSync(resolve(__dirname, '../../../../../deploy/relay/convo-hotel.conf'), 'utf8');
  const start = config.indexOf('location ^~ /hotel/api/v1/connect/hotels/ {');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = config.indexOf('\n}', start);
  expect(end).toBeGreaterThan(start);
  const route = config.slice(start, end);
  expect(route).toContain('proxy_pass_request_headers off;');
  for (const field of ['X-Harness-Session-ID', 'Idempotency-Key']) {
    const header = 'proxy_set_header ' + field + ' $http_' + field.toLowerCase().replaceAll('-', '_') + ';';
    expect(route).toContain(header);
    expect(config.slice(0, start) + config.slice(end)).not.toContain(header);
  }
});
