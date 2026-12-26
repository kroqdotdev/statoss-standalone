# Changelog

## Unreleased

- Needs Python 3.10 or later. Python 3.9 reached its end of life in
  October 2025, and the fixes for urllib3 and pytest need 3.10.

## 0.3.0 (14 Nov 2026)

- Two more colours a level can take: `ink`, which the server now gives
  info by default, and `ash`, which it gives debug and trace.

## 0.2.0 (11 Oct 2026)

- Logs: `statoss.logger` and `Client.logger` send log lines through
  sentry-sdk's logger when `init` has `enable_logs=True`. `trace`, `debug`,
  `info`, `warning`, `error` and `fatal` take a template, its values and
  `attributes=`.
- `logger.log(level, template, ...)` takes the schema's own levels, typed
  with `Literal` on the client `init` returns. An own level is sent at its
  range's level with its severity and the attribute `statoss.level`.
- Needs sentry-sdk 2.35.0 or later.

## 0.1.0 (8 Oct 2026)

- sentry-sdk with the app's own levels, categories and fields:
  `define_schema`, a typed `Client` from `init`, `capture_exception`,
  `capture_message` and `set_category`.
