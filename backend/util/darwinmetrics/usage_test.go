//go:build darwin
// +build darwin

package darwinmetrics

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestReadUsage(t *testing.T) {
	before, err := ReadUsage()
	require.NoError(t, err)

	// Use the CPU for long enough to be counted.
	for start := time.Now(); time.Since(start) < 50*time.Millisecond; {
	}

	after, err := ReadUsage()
	require.NoError(t, err)

	spent := after.CPUTime - before.CPUTime
	require.Greater(t, spent, 10*time.Millisecond, "CPU time is in real time units")
	require.Less(t, spent, 5*time.Second, "CPU time is in real time units")
	require.Len(t, after.QoS, 7)
	require.NotEmpty(t, after.DiskPriority)
	require.True(t, after.HasMachine)
	require.NotEmpty(t, after.MemoryPressure)
}
