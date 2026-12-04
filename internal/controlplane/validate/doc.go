// Package validate checks a candidate topology before it is applied: weights
// sum to 100, every edge ends at a reachable target, no cycles, pipeline order
// is the fixed protocol order.
package validate
