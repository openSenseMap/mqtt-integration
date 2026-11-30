import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MqttIntegration } from "../../src/types.js";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  config: {
    RETRY_DELAY_MS: 100,
  },
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("mqtt", () => ({
  default: {
    connect: mocks.connect,
  },
}));

vi.mock("../../src/config.js", () => ({
  config: mocks.config,
}));

vi.mock("../../src/logger.js", () => ({
  logger: mocks.logger,
}));

import { MqttClientManager } from "../../src/mqtt-client.js";

class FakeMqttClient extends EventEmitter {
  connected = false;
  readonly safetyErrorListener = vi.fn();
  readonly internalCloseListener = vi.fn();
  readonly subscribeAsync = vi.fn(async (_topic: string) => []);
  readonly endAsync = vi.fn(async () => {
    this.connected = false;
    this.emit("close");
  });

  constructor() {
    super();

    // mqtt.connect() installs a no-op error listener and MqttClient installs
    // internal lifecycle listeners. Manager teardown must retain both.
    this.on("error", this.safetyErrorListener);
    this.on("close", this.internalCloseListener);
  }

  establishConnection() {
    this.connected = true;
    this.emit("connect");
  }

  loseConnection() {
    this.connected = false;
    this.emit("close");
  }
}

const integration = (
  overrides: Partial<MqttIntegration> = {}
): MqttIntegration => ({
  deviceId: "device-1",
  enabled: true,
  url: "mqtt://broker.example:1883",
  topic: "sensors/#",
  messageFormat: "json",
  connectionOptions: {
    connectTimeout: 250,
  },
  ...overrides,
});

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("MqttClientManager", () => {
  const processMessage = vi.fn(async () => undefined);

  beforeEach(() => {
    mocks.connect.mockReset();
    mocks.config.RETRY_DELAY_MS = 100;
    mocks.logger.debug.mockReset();
    mocks.logger.info.mockReset();
    mocks.logger.warn.mockReset();
    mocks.logger.error.mockReset();
    processMessage.mockClear();
  });

  const createManager = () =>
    new MqttClientManager({ processMessage } as any);

  it("configures MQTT.js recovery and reports only subscribed clients", async () => {
    const client = new FakeMqttClient();
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());

    expect(mocks.connect).toHaveBeenCalledWith(
      "mqtt://broker.example:1883",
      expect.objectContaining({
        connectTimeout: 250,
        reconnectPeriod: 100,
        reconnectOnConnackError: false,
        resubscribe: false,
      })
    );
    expect(manager.isConnected("device-1")).toBe(false);
    expect(manager.getConnectionCount()).toBe(0);

    client.establishConnection();
    await flushMicrotasks();

    expect(client.subscribeAsync).toHaveBeenCalledWith("sensors/#");
    expect(manager.isConnected("device-1")).toBe(true);
    expect(manager.getConnectionCount()).toBe(1);
    expect(manager.getConnectedDeviceIds()).toEqual(["device-1"]);

    client.emit("message", "sensors/temperature", Buffer.from("21.5"));
    expect(processMessage).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: "device-1" }),
      "sensors/temperature",
      Buffer.from("21.5")
    );
  });

  it("lets MQTT.js recover a CONNACK timeout on the same client", async () => {
    const client = new FakeMqttClient();
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());

    client.loseConnection();
    expect(() =>
      client.emit("error", new Error("connack timeout"))
    ).not.toThrow();

    expect(client.endAsync).not.toHaveBeenCalled();
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(manager.getIntegration("device-1")).toBeDefined();

    client.emit("reconnect");
    client.establishConnection();
    await flushMicrotasks();

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(manager.isConnected("device-1")).toBe(true);
  });

  it("clears readiness and resubscribes after a live connection drops", async () => {
    const client = new FakeMqttClient();
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());
    client.establishConnection();
    await flushMicrotasks();
    expect(manager.isConnected("device-1")).toBe(true);

    // Treat the lifecycle event as authoritative instead of relying only on
    // the client's public `connected` property.
    client.emit("offline");
    expect(client.connected).toBe(true);
    expect(manager.isConnected("device-1")).toBe(false);

    client.loseConnection();

    expect(manager.isConnected("device-1")).toBe(false);
    expect(client.endAsync).not.toHaveBeenCalled();

    client.emit("reconnect");
    client.establishConnection();
    await flushMicrotasks();

    expect(client.subscribeAsync).toHaveBeenCalledTimes(2);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(manager.isConnected("device-1")).toBe(true);
  });

  it("does not accept a stale SUBACK from a closed connection", async () => {
    const client = new FakeMqttClient();
    let finishFirstSubscription: (() => void) | undefined;
    client.subscribeAsync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirstSubscription = () => resolve([]);
        })
    );
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());
    client.establishConnection();
    client.loseConnection();

    expect(manager.isConnected("device-1")).toBe(false);

    client.emit("reconnect");
    client.establishConnection();
    await flushMicrotasks();
    expect(manager.isConnected("device-1")).toBe(true);

    finishFirstSubscription?.();
    await flushMicrotasks();
    expect(manager.isConnected("device-1")).toBe(true);
  });

  it("keeps a rejected subscription unready until a later reconnect", async () => {
    const client = new FakeMqttClient();
    client.subscribeAsync.mockRejectedValueOnce(
      new Error("subscription rejected")
    );
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());
    client.establishConnection();
    await flushMicrotasks();

    expect(manager.isConnected("device-1")).toBe(false);
    expect(client.endAsync).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to subscribe"),
      expect.objectContaining({ error: expect.any(Error) })
    );

    client.loseConnection();
    client.emit("reconnect");
    client.establishConnection();
    await flushMicrotasks();

    expect(client.subscribeAsync).toHaveBeenCalledTimes(2);
    expect(manager.isConnected("device-1")).toBe(true);
  });

  it("contains subscription errors in the event handler", async () => {
    const client = new FakeMqttClient();
    client.subscribeAsync.mockRejectedValueOnce(new Error("invalid topic"));
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());

    client.establishConnection();
    await flushMicrotasks();
    expect(manager.isConnected("device-1")).toBe(false);
    expect(client.endAsync).not.toHaveBeenCalled();
  });

  it("ends explicitly without removing MQTT.js internal listeners", async () => {
    const client = new FakeMqttClient();
    const removeAllListeners = vi.spyOn(client, "removeAllListeners");
    mocks.connect.mockReturnValue(client);
    const manager = createManager();

    await manager.connect(integration());
    await manager.disconnect("device-1");

    expect(client.endAsync).toHaveBeenCalledWith(true);
    expect(removeAllListeners).not.toHaveBeenCalled();
    expect(client.listeners("error")).toEqual([client.safetyErrorListener]);
    expect(client.listeners("close")).toEqual([client.internalCloseListener]);
    expect(manager.getIntegration("device-1")).toBeUndefined();

    expect(() =>
      client.emit("error", new Error("late connack timeout"))
    ).not.toThrow();

    client.establishConnection();
    client.emit("message", "sensors/stale", Buffer.from("stale"));
    expect(client.subscribeAsync).not.toHaveBeenCalled();
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("reports synchronous client setup failures without retaining dead state", async () => {
    const setupError = new Error("unsupported protocol");
    mocks.connect.mockImplementationOnce(() => {
      throw setupError;
    });
    const manager = createManager();

    await expect(manager.connect(integration())).rejects.toBe(setupError);

    expect(manager.getIntegration("device-1")).toBeUndefined();
    expect(manager.getConnectionCount()).toBe(0);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to start MQTT connection"),
      expect.objectContaining({ error: setupError })
    );

    const replacementClient = new FakeMqttClient();
    mocks.connect.mockReturnValue(replacementClient);
    await manager.connect(integration());
    replacementClient.establishConnection();
    await flushMicrotasks();

    expect(manager.isConnected("device-1")).toBe(true);
  });

  it("starts only the newest of several overlapping replacements", async () => {
    const firstClient = new FakeMqttClient();
    const newestClient = new FakeMqttClient();
    let finishFirstEnd: (() => void) | undefined;
    firstClient.endAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirstEnd = () => {
            firstClient.connected = false;
            firstClient.emit("close");
            resolve();
          };
        })
    );
    mocks.connect
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(newestClient);
    const manager = createManager();

    await manager.connect(integration({ url: "mqtt://first.example:1883" }));
    firstClient.establishConnection();
    await flushMicrotasks();

    const middleConnection = manager.connect(
      integration({ url: "mqtt://middle.example:1883", topic: "middle/#" })
    );
    const newestConnection = manager.connect(
      integration({ url: "mqtt://newest.example:1883", topic: "newest/#" })
    );

    await flushMicrotasks();
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(finishFirstEnd).toBeDefined();

    firstClient.emit("message", "sensors/stale", Buffer.from("stale"));
    expect(processMessage).not.toHaveBeenCalled();

    finishFirstEnd?.();
    await Promise.all([middleConnection, newestConnection]);

    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(mocks.connect).toHaveBeenNthCalledWith(
      2,
      "mqtt://newest.example:1883",
      expect.objectContaining({ reconnectPeriod: 100 })
    );

    newestClient.establishConnection();
    await flushMicrotasks();
    expect(manager.isConnected("device-1")).toBe(true);
    expect(manager.getIntegration("device-1")?.topic).toBe("newest/#");
  });
});
