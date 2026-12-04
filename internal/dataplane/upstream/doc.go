// Package upstream owns per-target behaviour: connection draining on route
// switch, passive retry of 502/503 to the next healthy target, and the circuit
// breaker with half-open probes.
package upstream
