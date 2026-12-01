# openSenseMap MQTT Integration

This microservice is responsible for connecting devices to MQTT brokers, decoding incoming messages, and sending them to the openSenseMap API. 

## Workflow with the main application

The openSenseMap app owns users and devices. This service owns MQTT configs and broker connections. The service provides a JSON schema for generating config forms in the app.

```mermaid
sequenceDiagram
    participant App as openSenseMap
    participant Svc as MQTT service
    participant DB as Service DB
    participant Broker as MQTT broker

    App->>Svc: GET /integrations/schema/mqtt (form schema)
    App->>Svc: PUT /integrations/:deviceId
    Svc->>DB: upsert config
    Svc-->>App: 200 (saved config)
    Svc->>Broker: connect + subscribe (async)
    Broker->>Svc: message
    Svc->>App: POST /api/boxes/:deviceId/data
    App->>Svc: DELETE /integrations/:deviceId
```

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness check plus the number of subscribed connections. No auth needed. |
| `GET /meta` | Service name and git revision |
| `GET /integrations/schema/mqtt` | JSON Schema and uiSchema the app uses to render the config form |
| `GET/PUT/DELETE /integrations/:deviceId` | Read, create or update, or remove a device's integration |

`PUT` and `DELETE` (re)connect or disconnect the broker connection right away. On startup the service loads all enabled integrations from its database and connects them.
