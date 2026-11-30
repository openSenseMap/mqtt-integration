import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import { config } from "./config.js";
import { logger } from "./logger.js";
import type { MessageProcessor } from "./message-processor.js";
import type { MqttIntegration } from "./types.js";

interface ConnectionState {
  integration: MqttIntegration;
  client?: MqttClient;
  ready: boolean;
  stopped: boolean;
  subscriptionGeneration: number;
  startPromise?: Promise<void>;
  stopPromise?: Promise<void>;
  detachListeners?: () => void;
}

const USER_CONNECT_OPTIONS_ALLOWED_KEYS = [
  "keepalive",
  "reschedulePings",
  "clientId",
  "username",
  "password",
  "connectTimeout",
] as const;

export class MqttClientManager {
  private connections: Map<string, ConnectionState> = new Map();
  private messageProcessor: MessageProcessor;

  constructor(messageProcessor: MessageProcessor) {
    this.messageProcessor = messageProcessor;
  }

  /**
   * Start an MQTT connection lifecycle for a device. MQTT.js owns transport
   * recovery; this manager only coordinates application state and replacement.
   */
  connect(integration: MqttIntegration): Promise<void> {
    const { deviceId } = integration;
    const previousState = this.connections.get(deviceId);
    const state: ConnectionState = {
      integration,
      ready: false,
      stopped: false,
      subscriptionGeneration: 0,
    };

    // Publish the replacement before awaiting teardown. Together with the
    // identity checks below, this guarantees that the newest update wins.
    this.connections.set(deviceId, state);

    const startPromise = this.startState(state, previousState);
    state.startPromise = startPromise;
    return startPromise;
  }

  private async startState(state: ConnectionState, previousState?: ConnectionState): Promise<void> {
    if (previousState) {
      await this.stopState(previousState);
    }

    if (!this.isCurrent(state)) return;

    const { deviceId, url } = state.integration;
    logger.info(`Starting MQTT connection for device ${deviceId}`);

    try {
      this.createClient(state);
    } catch (error) {
      if (!this.isCurrent(state)) return;

      state.stopped = true;
      this.connections.delete(deviceId);
      logger.error(`Failed to start MQTT connection for device ${deviceId}`, {
        error,
        url,
      });
      throw error;
    }
  }

  private createClient(state: ConnectionState): void {
    const { deviceId, url, topic, connectionOptions } = state.integration;
    const opts = this.parseConnectionOptions(connectionOptions);

    logger.debug(`Creating MQTT client for ${deviceId}`, {
      url,
      topic,
      clientId: opts.clientId,
    });

    const client = mqtt.connect(url, opts);
    state.client = client;

    const invalidateSubscription = () => {
      state.ready = false;
      state.subscriptionGeneration += 1;
    };

    const onConnect = () => {
      if (!this.isCurrentClient(state, client)) return;

      state.ready = false;
      const subscriptionGeneration = ++state.subscriptionGeneration;
      void this.subscribe(state, client, subscriptionGeneration);
    };

    const onClose = () => {
      invalidateSubscription();
      if (!this.isCurrentClient(state, client)) return;
      logger.warn(`MQTT connection closed for device ${deviceId}`);
    };

    const onOffline = () => {
      invalidateSubscription();
    };

    const onError = (error: Error) => {
      if (!this.isCurrentClient(state, client)) return;
      logger.warn(`MQTT error for device ${deviceId}`, { error });
    };

    const onMessage = (messageTopic: string, message: Buffer) => {
      if (!this.isCurrentClient(state, client) || !state.ready) return;

      void this.messageProcessor.processMessage(state.integration, messageTopic, message);
    };

    state.detachListeners = () => {
      client.off("connect", onConnect);
      client.off("offline", onOffline);
      client.off("close", onClose);
      client.off("error", onError);
      client.off("message", onMessage);
    };

    client.on("connect", onConnect);
    client.on("offline", onOffline);
    client.on("close", onClose);
    client.on("error", onError);
    client.on("message", onMessage);
  }

  private async subscribe(
    state: ConnectionState,
    client: MqttClient,
    subscriptionGeneration: number,
  ): Promise<void> {
    const { deviceId, topic } = state.integration;
    logger.debug(`MQTT connected, subscribing to topic: ${topic}`);

    try {
      await client.subscribeAsync(topic);
    } catch (error) {
      if (this.isActiveSubscription(state, client, subscriptionGeneration)) {
        logger.error(`Failed to subscribe device ${deviceId} to ${topic}`, {
          error,
        });
      }
      return;
    }

    // A stale SUBACK may arrive after replacement or transport closure.
    if (!this.isActiveSubscription(state, client, subscriptionGeneration) || !client.connected) {
      return;
    }

    state.ready = true;
    logger.info(`Subscribed to topic ${topic} for device ${deviceId}`);
  }

  /**
   * Parse user-provided options while keeping lifecycle policy manager-owned.
   */
  private parseConnectionOptions(userOptions?: Record<string, any>): IClientOptions {
    const opts: IClientOptions = {};

    if (userOptions && typeof userOptions === "object") {
      for (const key of USER_CONNECT_OPTIONS_ALLOWED_KEYS) {
        if (userOptions[key] !== undefined) {
          (opts as any)[key] = userOptions[key];
        }
      }
    }

    if (!opts.clientId || typeof opts.clientId !== "string") {
      opts.clientId = `osm_${Math.random().toString(16).substring(2, 10)}`;
    }

    const connectTimeout = Number(opts.connectTimeout);
    opts.connectTimeout =
      Number.isFinite(connectTimeout) && connectTimeout > 0 ? connectTimeout : 5000;

    const reconnectPeriod = Number(config.RETRY_DELAY_MS);
    opts.reconnectPeriod =
      Number.isFinite(reconnectPeriod) && reconnectPeriod > 0 ? reconnectPeriod : 60000;

    // Explicit broker refusals usually indicate invalid credentials or ACLs.
    // Timeouts and dropped transports still reconnect with this disabled.
    opts.reconnectOnConnackError = false;

    // Subscribe explicitly after every connection so readiness represents a
    // successful SUBACK, not merely an established transport.
    opts.resubscribe = false;

    return opts;
  }

  /**
   * Stop a state exactly once. Waiting for startPromise serializes overlapping
   * replacements without allowing an intermediate client to start.
   */
  private async stopState(state: ConnectionState): Promise<void> {
    if (!state.stopPromise) {
      state.stopped = true;
      state.ready = false;
      state.subscriptionGeneration += 1;

      state.stopPromise = (async () => {
        if (state.startPromise) {
          try {
            await state.startPromise;
          } catch {
            // Startup failures are logged and returned to the original caller.
            // They must not prevent a newer configuration from replacing it.
          }
        }

        const client = state.client;
        if (!client) return;

        try {
          // endAsync clears MQTT.js's reconnect timer. Keep our listeners in
          // place until it finishes so shutdown-time errors remain handled.
          await client.endAsync(true);
        } catch (error) {
          logger.warn(`Error closing client for ${state.integration.deviceId}`, {
            error,
          });
        } finally {
          state.detachListeners?.();
          state.detachListeners = undefined;
          if (state.client === client) {
            state.client = undefined;
          }
        }
      })();
    }

    await state.stopPromise;
  }

  private isCurrent(state: ConnectionState): boolean {
    return !state.stopped && this.connections.get(state.integration.deviceId) === state;
  }

  private isCurrentClient(state: ConnectionState, client: MqttClient): boolean {
    return this.isCurrent(state) && state.client === client;
  }

  private isActiveSubscription(
    state: ConnectionState,
    client: MqttClient,
    subscriptionGeneration: number,
  ): boolean {
    return (
      this.isCurrentClient(state, client) && state.subscriptionGeneration === subscriptionGeneration
    );
  }

  /**
   * Disconnect a device and cancel MQTT.js recovery for it.
   */
  async disconnect(deviceId: string): Promise<void> {
    const state = this.connections.get(deviceId);
    if (!state) return;

    logger.info(`Disconnecting device ${deviceId}`);

    // Invalidate synchronously so stale callbacks and messages are ignored
    // while asynchronous client teardown is in progress.
    this.connections.delete(deviceId);
    await this.stopState(state);

    logger.info(`Disconnected device ${deviceId}`);
  }

  /**
   * Disconnect all clients and cancel their MQTT.js reconnect loops.
   */
  async disconnectAll(): Promise<void> {
    logger.info("Disconnecting all MQTT clients...");

    const states = Array.from(this.connections.values());
    for (const state of states) {
      if (this.connections.get(state.integration.deviceId) === state) {
        this.connections.delete(state.integration.deviceId);
      }
    }

    await Promise.all(states.map((state) => this.stopState(state)));
    logger.info("All MQTT clients disconnected");
  }

  getConnectionCount(): number {
    return Array.from(this.connections.values()).filter((state) => this.isReady(state)).length;
  }

  isConnected(deviceId: string): boolean {
    const state = this.connections.get(deviceId);
    return state ? this.isReady(state) : false;
  }

  getConnectedDeviceIds(): string[] {
    return Array.from(this.connections.entries())
      .filter(([, state]) => this.isReady(state))
      .map(([deviceId]) => deviceId);
  }

  getIntegration(deviceId: string) {
    return this.connections.get(deviceId)?.integration;
  }

  private isReady(state: ConnectionState): boolean {
    return this.isCurrent(state) && state.ready && state.client?.connected === true;
  }
}
