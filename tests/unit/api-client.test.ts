import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  config: {
    API_URL: "http://api.example",
    API_SERVICE_KEY: "service-key",
  },
  logger: {
    info: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../../src/config.js", () => ({
  config: mocks.config,
}));

vi.mock("../../src/logger.js", () => ({
  logger: mocks.logger,
}));

import { ApiClient } from "../../src/api-client.js";

describe("ApiClient", () => {
  const measurements = [
    {
      sensor_id: "sensor-1",
      value: 21.5,
      createdAt: "2026-10-28T10:00:00.000Z",
    },
    {
      sensor_id: "sensor-2",
      value: 48,
      createdAt: "2026-10-28T10:00:00.000Z",
    },
  ];

  beforeEach(() => {
    mocks.logger.info.mockReset();
    mocks.logger.error.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends one HTTP batch containing all measurements", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("Measurements saved in box", { status: 201 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await new ApiClient().sendMeasurements({
      deviceId: "device-123",
      measurements,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://api.example/api/boxes/device-123/data",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Service-Key": "service-key",
        },
        body: JSON.stringify(measurements),
      }
    );
  });

  it("rejects and logs a failed batch response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("Invalid sensor", { status: 422 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new ApiClient().sendMeasurements({
      deviceId: "device-123",
      measurements,
    });

    await expect(request).rejects.toThrow(
      "Failed to send measurements: 422 Invalid sensor"
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      "Failed to send measurements for device device-123",
      expect.objectContaining({
        batchSize: 2,
        errorMessage: "Failed to send measurements: 422 Invalid sensor",
      })
    );
  });
});
