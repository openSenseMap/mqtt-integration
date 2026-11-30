import { afterEach, describe, expect, it, vi } from 'vitest';

describe('service metadata', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('exposes the trimmed git revision and service name', async () => {
    vi.stubEnv('GIT_REVISION', ' abc123 ');

    const { serviceMetadata } = await import('../../src/service-metadata.js');

    expect(serviceMetadata).toEqual({
      service: 'mqtt-integration',
      revision: 'abc123',
    });
  });

  it('falls back to unknown when no revision is provided', async () => {
    vi.stubEnv('GIT_REVISION', '   ');

    const { serviceMetadata } = await import('../../src/service-metadata.js');

    expect(serviceMetadata.revision).toBe('unknown');
  });

  it('sets the service revision response header', async () => {
    vi.stubEnv('GIT_REVISION', 'abc123');
    const { setServiceMetadataHeaders } = await import(
      '../../src/service-metadata.js'
    );
    const response = { setHeader: vi.fn() };

    setServiceMetadataHeaders(response);

    expect(response.setHeader).toHaveBeenCalledWith(
      'X-Service-Revision',
      'abc123'
    );
  });
});
