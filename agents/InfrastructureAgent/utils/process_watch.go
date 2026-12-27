package utils

import (
	"maps"
	"slices"
	"strconv"
	"strings"

	"oneuptime-infrastructure-agent/model"
)

// A report details at most 100 processes, the ones using the most CPU, then
// memory. A monitor's process filter judged on those alone read an idle
// nginx on a busy host as stopped, and its "Is Not Executing" fired for a
// process that was running (#12655).
//
// So OneUptime tells the agent what the monitor's filters name
// (model.WatchedProcesses), and the agent looks for those among every process
// it lists. A process it finds is reported with the 100, and the report says
// what the agent looked for. Looking costs nothing more for the PIDs, and on
// Linux nothing more for most names: the stat the agent already read of each
// process holds its name. Only a command line, or a name the kernel cut to 15
// bytes that a watched name starts with, is read for it - and only while a
// filter names one.

const (
	// maxWatchedValuesPerKind bounds what the agent looks for: each value
	// found adds a process to every report. OneUptime sends at most 50.
	maxWatchedValuesPerKind = 50
	// maxWatchedValueBytes bounds a value: a command line is reported, and
	// compared, cut to MaxProcessCmdlineBytes.
	maxWatchedValueBytes = 4096
)

// normalizedProcessValue is a name, command line or PID as a monitor's process
// filter compares it with its value: trimmed, in lower case.
func normalizedProcessValue(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

// NormalizeWatchedProcesses is what the agent looks for of w: each value
// trimmed and in lower case, once, at most maxWatchedValuesPerKind of each
// kind. Nil for nil.
func NormalizeWatchedProcesses(w *model.WatchedProcesses) *model.WatchedProcesses {
	if w == nil {
		return nil
	}
	normalize := func(values []string) []string {
		kept := make([]string, 0, len(values))
		seen := make(map[string]bool, len(values))
		for _, value := range values {
			value = normalizedProcessValue(value)
			if value == "" || len(value) > maxWatchedValueBytes || seen[value] {
				continue
			}
			if len(kept) == maxWatchedValuesPerKind {
				break
			}
			seen[value] = true
			kept = append(kept, value)
		}
		return kept
	}
	return &model.WatchedProcesses{
		Names:    normalize(w.Names),
		Commands: normalize(w.Commands),
		PIDs:     normalize(w.PIDs),
	}
}

// commNamer is a listed process that tells its name without more being read
// of it, or how its name starts when the name is long: on Linux, the command
// name in the stat read to rank it, which the kernel cuts to 15 bytes
// (procs_linux.go).
type commNamer interface {
	// commName is the command name, whether it is the process's whole name,
	// and whether it could be read at all.
	commName() (name string, whole bool, read bool)
}

// watchSearch is what is still looked for: the values no process found so far
// has.
type watchSearch struct {
	names, commands map[string]bool
	pids            map[int32]bool
	sortedNames     []string
}

func valueSet(values []string) map[string]bool {
	if len(values) == 0 {
		return nil
	}
	set := make(map[string]bool, len(values))
	for _, value := range values {
		set[value] = true
	}
	return set
}

// newWatchSearch looks for what watch names, but for the values the reported
// processes already have.
func newWatchSearch(watch *model.WatchedProcesses, reported []*model.ServerProcess) *watchSearch {
	search := &watchSearch{
		names:    valueSet(watch.Names),
		commands: valueSet(watch.Commands),
	}
	// Parse the handful of watched PIDs once. Only the exact decimal
	// spelling matches a reported PID: "+12" and "012" do not match 12.
	if len(watch.PIDs) > 0 {
		search.pids = make(map[int32]bool, len(watch.PIDs))
		for _, value := range watch.PIDs {
			if pid, err := strconv.ParseInt(value, 10, 32); err == nil && strconv.FormatInt(pid, 10) == value {
				search.pids[int32(pid)] = true
			}
		}
	}
	for _, p := range reported {
		if search.done() {
			break
		}
		if len(search.names) > 0 {
			delete(search.names, normalizedProcessValue(p.Name))
		}
		if len(search.commands) > 0 {
			delete(search.commands, normalizedProcessValue(p.Command))
		}
		delete(search.pids, p.Pid)
	}
	return search
}

func (s *watchSearch) done() bool {
	return len(s.names) == 0 && len(s.commands) == 0 && len(s.pids) == 0
}

// reportIfWatched reports a process once for all the values it matches.
func (s *watchSearch) reportIfWatched(r rankedProcess, totalMemory uint64) *model.ServerProcess {
	p := r.process
	pidMatches := len(s.pids) > 0 && s.pids[p.PID()]
	var name, command string
	var nameMatches, commandMatches bool
	if len(s.names) > 0 {
		var ok bool
		name, ok = s.nameOf(p)
		nameMatches = ok && s.names[name]
	}
	if len(s.commands) > 0 {
		if cmdline, err := p.Cmdline(); err == nil {
			command = normalizedProcessValue(truncateCmdline(cmdline, MaxProcessCmdlineBytes))
			commandMatches = s.commands[command]
		}
	}
	if !pidMatches && !nameMatches && !commandMatches {
		return nil
	}
	proc := reportedProcess(r, totalMemory)
	if proc == nil {
		// It could not be named. Keep looking for another process with the value.
		return nil
	}
	delete(s.pids, proc.Pid)
	if nameMatches {
		delete(s.names, name)
	}
	if commandMatches {
		delete(s.commands, command)
	}
	return proc
}

// nameOf is p's name, normalized, when it may be one looked for. A name its
// stat holds whole is taken from there; one the kernel cut to 15 bytes is
// read whole, as the report names the process, only when a name looked for
// starts with it.
func (s *watchSearch) nameOf(p runningProcess) (string, bool) {
	if namer, ok := p.(commNamer); ok {
		comm, whole, read := namer.commName()
		if read {
			comm = normalizedProcessValue(comm)
			if whole {
				return comm, true
			}
			if !s.someNameStartsWith(comm) {
				return "", false
			}
		}
	}

	name, err := p.Name()
	if err != nil {
		return "", false
	}
	return normalizedProcessValue(name), true
}

func (s *watchSearch) someNameStartsWith(prefix string) bool {
	// Only a cut name needs a prefix search. The remaining set only
	// shrinks, so its size tells us when the sorted copy needs refreshing.
	if len(s.sortedNames) != len(s.names) {
		s.sortedNames = slices.AppendSeq(s.sortedNames[:0], maps.Keys(s.names))
		slices.Sort(s.sortedNames)
	}
	i, _ := slices.BinarySearch(s.sortedNames, prefix)
	return i < len(s.sortedNames) && strings.HasPrefix(s.sortedNames[i], prefix)
}

// watchedProcesses are the processes of rest - the ones not reported - that
// have a value watch names, each reported as the top ones are: one process for
// each value, the first found, in rest's order.
func watchedProcesses(watch *model.WatchedProcesses, reported []*model.ServerProcess, rest []rankedProcess, totalMemory uint64) []*model.ServerProcess {
	if watch == nil || len(rest) == 0 || len(watch.Names)+len(watch.Commands)+len(watch.PIDs) == 0 {
		return nil
	}

	search := newWatchSearch(watch, reported)
	var found []*model.ServerProcess
	for _, r := range rest {
		if search.done() {
			break
		}
		if proc := search.reportIfWatched(r, totalMemory); proc != nil {
			found = append(found, proc)
		}
	}
	return found
}
