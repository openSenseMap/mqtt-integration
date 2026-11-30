import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/integration.server.js', () => ({
  integrationsRepository: {},
}));

describe('GET /meta', () => {
  let server: Server | undefined;
  let baseUrl: string;

  beforeEach(async () => {
    vi.stubEnv('API_SERVICE_KEY', 'test-service-key');
    vi.stubEnv('GIT_REVISION', ' abc123 ');
    vi.resetModules();

    const { createHttpServer } = await import('../../src/http-server.js');
    const app = createHttpServer(
      { getConnectionCount: () => 0 } as any,
      {} as any,
      {} as any
    );

    server = app.listen(0);
    await once(server, 'listening');

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected the test server to listen on a TCP port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => (error ? reject(error) : resolve()));
      });
    }
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('requires the service key', async () => {
    const response = await fetch(`${baseUrl}/meta`);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(response.headers.get('x-service-revision')).toBeNull();
  });

  it('returns the service metadata and revision header', async () => {
    const response = await fetch(`${baseUrl}/meta`, {
      headers: { 'X-Service-Key': 'test-service-key' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      service: 'mqtt-integration',
      revision: 'abc123',
    });
    expect(response.headers.get('x-service-revision')).toBe('abc123');
  });
});
