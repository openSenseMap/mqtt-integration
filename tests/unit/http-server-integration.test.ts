import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const repositoryMocks = vi.hoisted(() => ({
  findByDeviceId: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../../src/integration.server.js', () => ({
  integrationsRepository: repositoryMocks,
}));

describe('PUT /integrations/:deviceId', () => {
  let server: Server | undefined;
  let baseUrl: string;
  const connect = vi.fn(() => Promise.resolve());

  beforeEach(async () => {
    vi.stubEnv('API_SERVICE_KEY', 'test-service-key');
    vi.resetModules();

    repositoryMocks.findByDeviceId.mockResolvedValue(undefined);
    repositoryMocks.create.mockImplementation(async (integration) => ({
      ...integration,
      enabled: true,
    }));

    const { createHttpServer } = await import('../../src/http-server.js');
    const app = createHttpServer(
      { connect, getConnectionCount: () => 0 } as any,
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

  it('accepts an mqtts broker URL and starts the integration', async () => {
    const response = await fetch(`${baseUrl}/integrations/device-1`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': 'test-service-key',
      },
      body: JSON.stringify({
        url: 'mqtts://broker.example:8883',
        topic: 'sensors/#',
        messageFormat: 'json',
      }),
    });

    expect(response.status).toBe(200);
    expect(repositoryMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        url: 'mqtts://broker.example:8883',
      })
    );
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        url: 'mqtts://broker.example:8883',
      })
    );
  });
});
