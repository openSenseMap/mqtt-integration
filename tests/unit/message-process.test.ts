import { describe, it, expect } from 'vitest'
import { MessageProcessor } from '../../src/message-processor'
import type { MqttIntegration } from '../../src/types'
import { createMockApiClient } from '../helpers/mock-api-client'

describe('MessageProcessor', () => {
  const deviceId = 'device-123'
  const topic = 'test/topic'
  const integration: MqttIntegration = {
    deviceId,
    enabled: true,
    url: 'mqtt://broker.example',
    topic,
    messageFormat: 'json',
  }

  it('skips messages without decoded measurements', async () => {
    const apiClient = createMockApiClient()
    const processor = new MessageProcessor(apiClient)

    await processor.processMessage(integration, topic, Buffer.from('{}'))

    expect(apiClient.sendMeasurements).not.toHaveBeenCalled()
  })

  it('sends all measurements from one MQTT message as one API batch', async () => {
    const apiClient = createMockApiClient()
    const processor = new MessageProcessor(apiClient)

    await processor.processMessage(
      integration,
      topic,
      Buffer.from(JSON.stringify({ sensor1: 42, sensor2: 18.5 })),
    )

    expect(apiClient.sendMeasurements).toHaveBeenCalledOnce()
    expect(apiClient.sendMeasurements).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId,
        measurements: [
          expect.objectContaining({
            sensor_id: 'sensor1',
            value: 42,
          }),
          expect.objectContaining({
            sensor_id: 'sensor2',
            value: 18.5,
          }),
        ],
      }),
    )
  })
})
