# Editor install check: Cursor and Windsurf (GT-F.62)

Cursor and Windsurf read Open VSX, not the Visual Studio Marketplace. This is the
check that the GateTest extension installs and activates in each. Nothing here
publishes anything; publishing is Boss Rule 2 (Craig).

## Published version (read without credentials, 2026-12-16)

| Source | Query | Version | Published | Status |
| --- | --- | --- | --- | --- |
| Visual Studio Marketplace | public gallery `extensionquery`, `GateTestHQ.gatetest` | 1.1.4 | 2026-10-04 | read (1.2.0 unvalidated; 1.2.1 pending publish) |
| Open VSX | `https://open-vsx.org/api/GateTestHQ/gatetest/latest` | 1.2.0 | 2026-12-16 | read (1.2.1 pending publish) |

Source version (package.json): 1.2.1 (bundles `@gatetest/cli@^1.65.1` compiled multi-line `dist/`).
Re-read and re-date this table before any release; `tests/vscode-extension-packaging.test.js`
fails if `package.json`, `package-lock.json` and this doc's source version drift.

## Install steps

### From Open VSX (Cursor and Windsurf)
1. Open the Extensions view (Cmd/Ctrl+Shift+X).
2. Search `GateTest`, publisher `GateTestHQ`, then Install.
3. Reload the window when prompted.

### Sideload a .vsix
1. Build it: `cd vscode-extension && npm ci && npm run package` (writes `gatetest-<version>.vsix`),
   or download the file from `https://open-vsx.org/extension/GateTestHQ/gatetest`.
2. Command Palette, `Extensions: Install from VSIX...`, choose the file.
   Terminal alternative: `cursor --install-extension gatetest-<version>.vsix` or
   `windsurf --install-extension gatetest-<version>.vsix`.
3. Reload the window.

### Verify (each editor)
1. Extensions view lists GateTest with the icon shown.
2. Run `GateTest: Scan Workspace (Quick)` on a small repo; findings appear in the Problems panel.
3. Record the editor build (Help, About) and the result below.

## Results

Not run by an agent: both editors are GUI apps and no install has been observed. Until a
row is filled with a date and observer, the install is `not_checked`.

| Editor | Editor version | Extension version | Install route | Activated, scan ran | Date | Observer |
| --- | --- | --- | --- | --- | --- | --- |
| Cursor | not_checked | | | not_checked | | |
| Windsurf | not_checked | | | not_checked | | |
