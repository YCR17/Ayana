// Package telemetry collects request records and metrics asynchronously:
// an in-memory ring buffer in lite mode, NATS -> ClickHouse in cluster mode.
// Raw error payloads are indexed by ray_id.
package telemetry
