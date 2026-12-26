package server

import "slices"

const (
	maxCachedDoc    = 2 << 20
	maxCachedBlocks = 10000
)

// Cache only the derived index of committed snapshots. The page lock, room
// generation and DB sequence must all match before comparing with it. A cold
// process, eviction or a commit made elsewhere uses full reconciliation.
type roomIndex struct {
	room      string
	seq       int64
	blocks    []indexedBlock
	plainSize int // zero unless eligible for a single plain paragraph commit
}

func (c *collaboration) previousIndex(room string, seq int64) *roomIndex {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, entry := range c.indexes {
		if entry.room == room && entry.seq == seq {
			return &entry
		}
	}
	return nil
}

func (c *collaboration) rememberIndex(next roomIndex) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, entry := range c.indexes {
		if entry.room == next.room {
			if entry.seq >= next.seq {
				return
			}
			c.indexes = slices.Delete(c.indexes, i, i+1)
			break
		}
	}
	if len(c.indexes) >= 4 {
		c.indexes = slices.Delete(c.indexes, 0, 1)
	}
	c.indexes = append(c.indexes, next)
}

// Only skip the delete scan if all IDs, types and ordinals are unchanged.
// Empty but non-nil means e.g. a formatting-only edit, still persisted in Yjs.
func indexChanges(prev, current []indexedBlock) []blockChange {
	if prev == nil || len(prev) != len(current) {
		return nil
	}
	changes := make([]blockChange, 0)
	for i, b := range current {
		a := prev[i]
		if a.ID != b.ID || a.Type != b.Type {
			return nil
		}
		if a.Image != b.Image || a.Checked != b.Checked || a.TaskState != b.TaskState ||
			a.TaskDate != b.TaskDate || a.Body != b.Body || !slices.Equal(a.LinkedPages, b.LinkedPages) {
			if len(changes) >= 64 {
				return nil
			}
			changes = append(changes, blockChange{b, i + 1})
		}
	}
	return changes
}
