//go:build linux

package utils

import (
	"strings"
	"testing"
)

const sampleProcStat = "1234 (web (worker)) S 1 1234 1234 0 -1 4194560 125 0 0 0 98765 1234 0 0 20 0 4 0 654321 16777216 2048"

func TestParseProcStatThroughResidentMemory(t *testing.T) {
	want := procStat{comm: "web (worker)", userTicks: 98765, systemTicks: 1234, startTicks: 654321, residentPages: 2048}
	for _, line := range []string{
		sampleProcStat,
		sampleProcStat + " 18446744073709551615 0 0 0\n",
		strings.ReplaceAll(sampleProcStat, " 0 ", "\t 0  "),
	} {
		got, err := parseProcStat([]byte(line))
		if err != nil || got != want {
			t.Errorf("parseProcStat(%q) = %+v, %v, want %+v", line, got, err, want)
		}
	}

	// A missing RSS or a bad counter must still fail, even at the last
	// field the agent reads.
	for _, line := range []string{
		strings.TrimSuffix(sampleProcStat, " 2048"),
		strings.Replace(sampleProcStat, "98765 1234", "98765 bad", 1),
		strings.Replace(sampleProcStat, "654321", "-1", 1),
		strings.Replace(sampleProcStat, "2048", "18446744073709551616", 1),
	} {
		if got, err := parseProcStat([]byte(line)); err == nil {
			t.Errorf("parseProcStat(%q) = %+v, want an error", line, got)
		}
	}
}

func BenchmarkParseProcStat(b *testing.B) {
	line := []byte(sampleProcStat + " 18446744073709551615 1 1 0 0 0 0 0 3670016 134433281 0 0 0 17 3 0 0 0 0 0 0 0 0 0 0 0 0 0\n")
	for b.Loop() {
		if _, err := parseProcStat(line); err != nil {
			b.Fatal(err)
		}
	}
}
