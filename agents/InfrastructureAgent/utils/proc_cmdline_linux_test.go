//go:build linux

package utils

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/shirou/gopsutil/v4/process"
)

func TestProcCmdlineMatchesReportedGopsutilCommand(t *testing.T) {
	root := writeSyntheticProc(t, manySyntheticProcesses(1))
	t.Setenv("HOST_PROC", root)
	path := filepath.Join(root, "1000", "cmdline")
	p := &procfsProcess{pid: 1000}
	reference := &process.Process{Pid: 1000}
	for name, raw := range map[string]string{
		"empty":                 "",
		"only separators":       strings.Repeat("\x00", 4096),
		"empty arguments":       "\x00\x00sh\x00\x00-c\x00 echo hi \x00\x00",
		"unterminated argument": "worker\x00--log=/var/log/worker",
		"separators span reads": "a\x00" + strings.Repeat("\x00", 4096) + "b\x00",
		"exactly at cap":        strings.Repeat("x", MaxProcessCmdlineBytes) + "\x00",
		"separator at cap":      strings.Repeat("x", MaxProcessCmdlineBytes-1) + "\x00y",
		"separator after cap":   strings.Repeat("x", MaxProcessCmdlineBytes) + "\x00y",
		"split rune":            strings.Repeat("x", MaxProcessCmdlineBytes-1) + "猫",
		"invalid UTF-8":         "app\x00\xff\xfe\x00",
		"large classpath":       "java\x00-cp\x00" + strings.Repeat("lib/a.jar:", 7000) + "\x00Main",
	} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
				t.Fatal(err)
			}
			full, err := reference.Cmdline()
			if err != nil {
				t.Fatal(err)
			}
			want := truncateCmdline(full, MaxProcessCmdlineBytes)
			got, err := p.Cmdline()
			if err != nil || got != want {
				t.Errorf("Cmdline() = %q, %v, want %q", got, err, want)
			}
		})
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if got, err := p.Cmdline(); err == nil || got != "" {
		t.Errorf("missing cmdline = %q, %v, want an empty command and an error", got, err)
	}
}

func TestProcCmdlineStopsAfterTheReportedPrefix(t *testing.T) {
	raw := "java\x00-cp\x00" + strings.Repeat("x", 64<<10)
	path := filepath.Join(t.TempDir(), "cmdline")
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	got, err := readProcCmdline(file)
	if err != nil || len(got) != MaxProcessCmdlineBytes {
		t.Fatalf("read %d bytes of command, %v", len(got), err)
	}
	offset, err := file.Seek(0, io.SeekCurrent)
	if err != nil || offset != MaxProcessCmdlineBytes+1 {
		t.Errorf("read %d bytes of the file, %v, want the prefix and one byte", offset, err)
	}
}

func TestProcCmdlineWatchMatchesTheReportedPrefix(t *testing.T) {
	resetProcessCPUReadings()
	cappingAt(t, 1)
	processes := manySyntheticProcesses(2)
	arg := strings.Repeat("x", MaxProcessCmdlineBytes-len("java ")-1)
	processes[1].cmdline = []string{"java", arg + "猫", "Main"}
	t.Setenv("HOST_PROC", writeSyntheticProc(t, processes))

	want := "java " + arg
	reported, _ := CollectServerProcessesWatching(watching(nil, []string{want}, nil))
	if len(reported) != 2 || reported[1].Pid != processes[1].pid || reported[1].Command != want {
		t.Errorf("reported %v, want the top process followed by the watched java command", reported)
	}
}

func BenchmarkProcCmdline(b *testing.B) {
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"short", []string{"/usr/bin/worker", "--serve"}},
		{"64KiB", []string{"java", "-cp", strings.Repeat("x", 64<<10), "Main"}},
	} {
		b.Run(tc.name, func(b *testing.B) {
			root := writeSyntheticProc(b, []syntheticProcess{{pid: 1000, comm: "worker", cmdline: tc.args}})
			b.Setenv("HOST_PROC", root)
			p := &procfsProcess{pid: 1000}
			for b.Loop() {
				cmdline, err := p.Cmdline()
				if err != nil {
					b.Fatal(err)
				}
				truncateCmdline(cmdline, MaxProcessCmdlineBytes)
			}
		})
	}
}
