package server

import "time"

// Only the authenticated sidecar can opt into per-commit timings. Return
// monotonic durations on the same request, without logging any identifiers.
type liveTiming struct {
	start, last time.Time
	ms          map[string]float64
}

func startLiveTiming() *liveTiming {
	now := time.Now()
	return &liveTiming{now, now, make(map[string]float64, 8)}
}

func (t *liveTiming) mark(stage string) {
	if t == nil {
		return
	}
	now := time.Now()
	t.ms[stage] += float64(now.Sub(t.last)) / float64(time.Millisecond)
	t.last = now
}
