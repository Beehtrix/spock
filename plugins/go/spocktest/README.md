# spocktest (Go)

Zero-dependency Go testing package (`github.com/leostera/spock/plugins/go/spocktest`) bridging `testing` + `log/slog` and [`spock trace`](https://github.com/leostera/spock).

- **One-line tests with `t.Cleanup`**: `rec := spocktest.Expect(t, "spec/stock_ledger.spock", "conserved")` checks automatically when the test finishes (skips if `t.Failed()`).
- **Works with `log/slog` AND typed hooks/channels**: pass `rec.Logger()` to `slog`-instrumented code (100% `t.Parallel()`-safe), or call thread-safe `rec.Init(s)` / `rec.Step("action", s)` with any Go struct or `map[string]any` from observers/tracers.
- **Strict coverage by default**: `RequireAllActions`, `RequireAllFields`, and `MaxStutters: 0` are enabled automatically (opt out with `spocktest.Partial()` or `spocktest.WithFields(false)`).

## Install

```sh
go get github.com/leostera/spock/plugins/go/spocktest
```

Requires the `spock` CLI on `PATH`, via `SPOCK_BIN`, or `spocktest.WithSpockBin`.

## Usage

### 1. With standard `*slog.Logger` (zero Spock import in prod code)

```go
func TestLedgerConforms(t *testing.T) {
    t.Parallel()
    rec := spocktest.Expect(t, "spec/stock_ledger.spock", "conserved")

    l := stockledger.New(2, rec.Logger())
    l.Reserve()
    l.Cancel()
}
```

### 2. With channels, observers, or trace hooks (e.g. `etcd-io/raft`, `hashicorp/raft`)

```go
rec := spocktest.Expect(
    t,
    "spec/raft_role.spock",
    "election",
    spocktest.WithInit(roleState{Role: "Follower", Term: 0}),
)
rec.Step("become_candidate", roleState{Role: "Candidate", Term: 1})
rec.Step("become_leader", roleState{Role: "Leader", Term: 1})
```

### 3. Closed-loop `spock test` (`mode = drive`) stdio driver

```go
func main() {
    var l *stockledger.Ledger
    spocktest.DriveMain(spocktest.DriverFuncs{
        ResetFunc: func(req spocktest.ResetRequest) (any, error) {
            l = stockledger.New(2, nil)
            return l.State(), nil
        },
        StepFunc: func(req spocktest.StepRequest) (any, error) {
            switch req.Action { // ShortAction already stripped ("State::reserve" -> "reserve")
            case "reserve":
                l.Reserve()
            case "cancel":
                l.Cancel()
            }
            return l.State(), nil
        },
    })
}
```

### Options

- `spocktest.Partial()` — relax strict coverage defaults for partial scenarios
- `spocktest.WithInit(state)` — pre-seed initial state for systems without an `init` event
- `spocktest.WithFields(false)` — action-only mode (emits `{}` states and disables `RequireAllFields`)
- `spocktest.WithDefaultLogger()` — temporarily install `rec.Logger()` as `slog.Default()` (non-parallel tests)
- `spocktest.WithSlogMapper(fn)` — translate human-prose `slog.Record` messages into Spock events
- `spocktest.WithCoverage(tracker)` — accumulate suite-wide coverage across tests
- `spocktest.WithDaemon()` / `spocktest.WithNoDaemon()` / `spocktest.WithSocket(path)` — opt into or configure `spockd` warm JIT reuse

## Example

See [`examples/stock_ledger`](examples/stock_ledger/) for a standalone runnable Go module with both passing and intentionally failing tests:

```sh
cd examples/stock_ledger
go test -race -v ./...
SPOCK_FAILING_EXAMPLES=1 go test -v -run TestFailing ./...
```
