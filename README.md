# SQL Worksheet Connection Label

Shows which connection an Oracle SQL Developer worksheet in VS Code is attached to, right in its
tab title. For unsaved worksheets, the extension inserts a comment line such as `-- ⛁ HR_DEV` at
the top. VS Code uses the first line as the tab title.

## How the connection is detected

SQL Developer writes every worksheet attach/detach, including the connection name, to its output
log "SQL Developer - Log". The extension tails this log and updates the tab title.

## Settings

| Setting | Default | |
|---|---|---|
| `sqlWorksheetLabel.insertHeader` | `true` | Insert the comment line (unsaved worksheets only) |
| `sqlWorksheetLabel.headerFormat` | `-- ⛁ ${connection}` | Format of the header line |

Requirement: `workbench.editor.untitled.labelFormat` is set to `content` (the default).

## Installation

Search for "SQL Worksheet Connection Label" in the VS Code Extensions view, or enter this in Quick
Open (`Ctrl+P`):

```
ext install DeEskalator.sql-worksheet-connection-label
```

Requires the "Oracle SQL Developer" extension. VS Code installs it automatically if needed.

## Building from source

Requires Node.js.

```sh
npm run package
code --install-extension sql-worksheet-connection-label-1.0.0.vsix
```
