# Go CLI Plus

`go` CLI commands, module management, build/test/debug tools for Golang projects in VS Code — a free companion to the base [Go extension](https://marketplace.visualstudio.com/items?itemName=golang.go).

**Install:** [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=danisss9.go-cli-plus) · [Open VSX](https://open-vsx.org/extension/danisss9/go-cli-plus)

## Features

All commands are available from the Command Palette under **Go CLI Plus** and bound to the `Ctrl+Shift+G` chord (`Cmd+Shift+G` on macOS).

### Run & Debug

| Command | Shortcut | Description |
|---------|----------|-------------|
| **Go: Run** | `Ctrl+Shift+G R` | Runs `go run` on a selected main package within a module |
| **Go: Debug** | `Ctrl+Shift+G D` | Launches a delve debug session via the Go extension |
| **Go: Build** | `Ctrl+Shift+G B` | Runs `go build ./...` |
| **Go: Test** | `Ctrl+Shift+G T` | Runs `go test ./...` |
| **Go: Test Current File** | `Ctrl+Shift+G Shift+T` | Runs tests in the active `_test.go` file, with optional `-run` filter per test function |

### Code Quality

| Command | Shortcut | Description |
|---------|----------|-------------|
| **Go: Format** | `Ctrl+Shift+G F` | Formats code with `go fmt`, `goimports`, or `gofumpt` |
| **Go: Vet** | `Ctrl+Shift+G V` | Runs `go vet`, `staticcheck`, or `golangci-lint` |
| **Go: Clean** | `Ctrl+Shift+G X` | Runs `go clean -cache -testcache ./...` |

### Module Management

| Command | Shortcut | Description |
|---------|----------|-------------|
| **Go: Mod Tidy** | `Ctrl+Shift+G M` | Runs `go mod tidy` |
| **Go: Mod Download** | `Ctrl+Shift+G O` | Runs `go mod download` |
| **Go: Update Dependencies** | `Ctrl+Shift+G U` | Runs `go get -u ./...` |
| **Go: Package Updates** | `Ctrl+Shift+G P` | Webview: pick outdated modules to update selectively |
| **Go: New Module** | `Ctrl+Shift+G N` | Initializes a new module with `go mod init` |

### Analysis & Intelligence

| Command | Shortcut | Description |
|---------|----------|-------------|
| **Go: Show Dependency Graph** | `Ctrl+Shift+G G` | Interactive cytoscape graph of `go mod graph` — search, expand, filter by updates |
| **Go: Security Scan** | `Ctrl+Shift+G S` | `govulncheck` scan for known CVEs/GHSAs with AI-powered fix suggestions |
| **Go: Check Build Errors** | `Ctrl+Shift+G E` | Runs build + vet, shows parsed errors with clickable links and AI auto-fix |
| **Go: Show Coverage** | `Ctrl+Shift+G 2` | Runs tests with coverage, shows per-file percentage bars in a webview |

### Test Explorer

The **Testing** sidebar is automatically populated with tests discovered from `_test.go` files. Run, debug, or measure coverage for individual tests, packages, or entire modules directly from the sidebar. Auto-refreshes when test files change.

| Command | Shortcut | Description |
|---------|----------|-------------|
| **Go: Refresh Tests** | `Ctrl+Shift+G 1` | Re-discovers tests across all modules |
| **Go: Clear Coverage Baseline** | `Ctrl+Shift+G 0` | Clears stored coverage baseline data |

### Navigation & Housekeeping

| Command | Shortcut | Description |
|---------|----------|-------------|
| **Go: Switch Source/Test File** | `Ctrl+Shift+G Tab` | Jumps between `foo.go` and `foo_test.go` |
| **Go: Check Tool Versions** | `Ctrl+Shift+G K` | Verifies the installed Go toolchain satisfies the `go` directive in `go.mod` |
| **Close Terminals** | `Ctrl+Shift+G C` | Multi-select close of extension-managed terminals |

### Automatic Checks

- **Dependency check** — watches `go.mod` / `go.work` and `.git/HEAD`; offers `go mod download` when dependencies are missing after a branch switch.
- **Tool version check** — verifies the installed Go version satisfies the `go` directive in `go.mod` on startup.

### Status Bar

A **Go CLI +** button in the status bar opens the Command Palette pre-filtered to Go CLI Plus commands.

## Module Model

Go CLI Plus discovers Go modules in your workspace:

1. If a `go.work` file exists, modules listed in its `use` directives are used.
2. Otherwise, the root `go.mod` (if present) plus any nested `go.mod` files found by scanning subdirectories (excluding `vendor/`, `node_modules/`, `.git/`, `testdata/`).

Module pickers offer **Current module** (detected from the active editor file) and **Last used** convenience entries, and remember the choice per command.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `goCliPlus.build.flags` | `""` | Additional flags for `go build` (e.g. `-race -v`) |
| `goCliPlus.test.flags` | `""` | Additional flags for `go test` (e.g. `-race -cover`) |
| `goCliPlus.test.timeout` | `""` | Timeout for `go test` (e.g. `60s`, `5m`) |
| `goCliPlus.run.args` | `""` | Arguments passed to the program on `go run` |
| `goCliPlus.format.tool` | `gofmt` | Formatter: `gofmt`, `goimports`, or `gofumpt` |
| `goCliPlus.lint.tool` | `vet` | Linter: `vet`, `staticcheck`, or `golangci-lint` |
| `goCliPlus.checkToolVersions.enabled` | `true` | Check Go toolchain version on startup |
| `goCliPlus.checkDependencies.enabled` | `true` | Offer `go mod download` when dependencies are missing |
| `goCliPlus.testExplorer.enabled` | `true` | Populate the Testing view with discovered tests |
| `goCliPlus.coverage.threshold.line` | `0` | Minimum line coverage % (0 = disabled) |
| `goCliPlus.coverage.threshold.branch` | `0` | Minimum branch coverage % (0 = disabled) |
| `goCliPlus.securityReview.govulncheck.enabled` | `true` | Enable govulncheck vulnerability scanning |
| `goCliPlus.securityReview.afterDownload.enabled` | `false` | Auto-scan after `go mod download` |
| `goCliPlus.ai.provider` | `copilot` | AI assistant for auto-fix: `copilot` or `claude` |
| `goCliPlus.ai.autoFixEnabled` | `true` | Show Auto Fix buttons in webviews |

## Requirements

- [Go](https://go.dev/dl/) installed and on your PATH
- [Go extension](https://marketplace.visualstudio.com/items?itemName=golang.go) (recommended, required for debugging)
- [delve](https://github.com/go-delve/delve) (required for debugging, installed automatically by the Go extension)
- [govulncheck](https://pkg.go.dev/golang.org/x/vuln/cmd/govulncheck) (optional, for security scanning — auto-installed on first scan)

## Snippets

The extension ships a set of Go code snippets (type `gcp-` prefix in a Go file):

- `gcp-test` — test function
- `gcp-bench` — benchmark function  
- `gcp-main` — main function
- `gcp-handler` — HTTP handler
- `gcp-struct` — struct with JSON tags
- `gcp-iface` — interface definition
- `gcp-err` — error check pattern

## Release Notes

See [CHANGELOG.md](CHANGELOG.md).
