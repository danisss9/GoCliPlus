# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-02-14

### Added

- **Dependency Graph** (`Ctrl+Shift+G G`): interactive cytoscape visualization of `go mod graph` output. Search modules, click to expand dependencies, filter by "has updates", view direct/indirect/main module distinction. Includes a Security Scan button.
- **Security Scanning** (`Ctrl+Shift+G S`): `govulncheck` integration — scans for known vulnerabilities (CVEs/GHSAs) in dependencies. Webview report with severity, fixed versions, references, and AI-powered fix suggestions. Auto-installs govulncheck if missing.
- **Package Updates Webview** (`Ctrl+Shift+G P`): lists outdated modules via `go list -u -m all`, pick which to update, runs `go get` + `go mod tidy` selectively.
- **Test Explorer**: populates the VS Code Testing view with tests discovered from `_test.go` files. Run, debug, and coverage profiles. Auto-refreshes on file changes. Click any test to jump to its source location.
- **Coverage** (`Ctrl+Shift+G 2`): `go test -coverprofile` with per-file coverage visualization in a webview (percentage bars, color-coded). Configurable coverage thresholds via `goCliPlus.coverage.threshold.line`.
- **AI Auto-fix**: "✦ Fix" buttons in the Build Errors webview open GitHub Copilot Chat or Claude Code with a ready-made fix prompt. Per-error and per-file ("fix all") modes. Configurable via `goCliPlus.ai.provider` and `goCliPlus.ai.autoFixEnabled`.
- **New keybindings**: `Ctrl+Shift+G G` (graph), `Ctrl+Shift+G S` (security), `Ctrl+Shift+G P` (updates), `Ctrl+Shift+G 1` (refresh tests), `Ctrl+Shift+G 2` (coverage), `Ctrl+Shift+G 0` (clear baseline).
- **New settings**: `goCliPlus.testExplorer.enabled`, `goCliPlus.coverage.threshold.line`, `goCliPlus.coverage.threshold.branch`, `goCliPlus.securityReview.govulncheck.enabled`, `goCliPlus.securityReview.afterDownload.enabled`.
- **CI/CD** — GitHub Actions workflows: `ci.yml` (type-check, lint, test on Ubuntu + Windows for every push/PR) and `publish.yml` (triggered by `gcp_*` tags: runs tests, packages the VSIX, creates a GitHub Release, publishes to the Visual Studio Marketplace and Open VSX).

## [1.0.0] - 2026-02-14

Initial release.

### Added

- **Module model** — discovers Go modules via `go.work` `use` directives or by scanning for `go.mod` files. Module pickers offer _Current module_ (detected from the active editor) and _Last used_ entries, and remember the choice per command.
- **Keyboard shortcuts** — all commands bound under the `Ctrl+Shift+G` chord (`Cmd+Shift+G` on macOS).
- **Run & debug commands**
  - `Go: Run` (`Ctrl+Shift+G R`) — runs `go run` on a selected main package.
  - `Go: Debug` (`Ctrl+Shift+G D`) — launches a delve debug session via the Go extension.
  - `Go: Build` (`Ctrl+Shift+G B`) — `go build ./...` with configurable flags.
  - `Go: Test` (`Ctrl+Shift+G T`) — `go test ./...` with configurable flags and timeout.
  - `Go: Test Current File` (`Ctrl+Shift+G Shift+T`) — runs tests in the active `_test.go` file with per-function `-run` filter.
- **Code quality**
  - `Go: Format` (`Ctrl+Shift+G F`) — `go fmt`, `goimports`, or `gofumpt`.
  - `Go: Vet` (`Ctrl+Shift+G V`) — `go vet`, `staticcheck`, or `golangci-lint`.
  - `Go: Check Build Errors` (`Ctrl+Shift+G E`) — runs build + vet, shows parsed errors in a webview with clickable file:line links.
  - `Go: Clean` (`Ctrl+Shift+G X`) — `go clean -cache -testcache`.
- **Module management**
  - `Go: Mod Tidy` (`Ctrl+Shift+G M`), `Go: Mod Download` (`Ctrl+Shift+G O`).
  - `Go: Update Dependencies` (`Ctrl+Shift+G U`) — `go get -u ./...`.
  - `Go: New Module` (`Ctrl+Shift+G N`) — `go mod init` wizard.
- **Navigation & housekeeping**
  - `Go: Switch Source/Test File` (`Ctrl+Shift+G Tab`) — jumps between `foo.go` and `foo_test.go`.
  - `Go: Check Tool Versions` (`Ctrl+Shift+G K`) — verifies Go toolchain against the `go` directive.
  - `Close Terminals` (`Ctrl+Shift+G C`) — multi-select close of extension-managed terminals.
- **Automatic checks** — dependency check on `go.mod`/`go.work` changes and git branch switches; tool version check on startup.
- **Status bar** — a **Go CLI +** button that opens the command palette filtered to this extension.
- **Snippets** — Go code snippets with `gcp-` prefix.
