//go:build darwin
// +build darwin

package darwinmetrics

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestReadScheduling(t *testing.T) {
	s := ReadScheduling()

	require.NotEmpty(t, s.Role)
	require.NotEmpty(t, s.MainClass)
	require.NotEmpty(t, s.Suppression)
}

func TestProbeQoS(t *testing.T) {
	const spin = 20 * time.Millisecond

	probes := ProbeQoS(spin)
	require.Len(t, probes, 6)
	require.Equal(t, "none", probes[0].Asked)

	for _, p := range probes {
		require.True(t, p.OK, p.Asked)
		require.Equal(t, spin, p.Wanted)
		require.Positive(t, p.CPU, p.Asked)
		require.Less(t, p.CPU, time.Second, "CPU time is in real time units")
	}

	// A thread that asks for a class is in it.
	require.Equal(t, "user-initiated", probes[4].Got)
	require.Equal(t, "background", probes[1].Got)
}
