# Changelog

## 1.0.0

- Initial release: the connection name of a SQL Developer worksheet appears as a comment line
  `-- ⛁ <connection>` at the top and therefore in the tab title.
- Connection changes are detected immediately by tailing the "SQL Developer - Log" output log.
- Settings: `sqlWorksheetLabel.insertHeader`, `sqlWorksheetLabel.headerFormat` (with a warning for
  formats without a distinctive marker character).
