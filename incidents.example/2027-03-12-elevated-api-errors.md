---
# An incident, as a Markdown file in the incidents folder next to
# config.yaml. The file's name is the incident's id: its page is
# /incidents/2027-03-12-elevated-api-errors. The page shows a change to the
# file within seconds. Updates posted in the dashboard stay beside the
# file's.
title: Elevated API errors
# The page's name, host or slug. Optional when there is one page.
page: Example
started: 2027-03-12T14:05:00Z
# none (default), degraded, partial or major. Anything but none sets the
# page's headline while the incident is open.
impact: partial
# Monitors and components it is about, by name. With a state, the row shows
# it while the incident is open. Leave it out for the whole page.
monitors:
  - API health
  - name: Database
    state: degraded
# Subscribers hear of each update. status is investigating, identified,
# monitoring or resolved.
updates:
  - at: 2027-03-12T14:05:00Z
    status: investigating
    body: Some API requests are answering with 500. We are looking into it.
  - at: 2027-03-12T14:30:00Z
    status: identified
    body: The primary database has run out of connections.
  - at: 2027-03-12T15:10:00Z
    status: resolved
    body: The connection limit was raised and errors have stopped.
# The text after the closing line is the post-mortem. Blank lines separate
# paragraphs, and a line that starts with # is a heading.
---

# What happened

A deploy at 13:50 UTC doubled the number of API workers, and each worker
opened its own database pool, which took the database past its limit.

# What we changed

The database limit was raised, and the pool size is now part of the deploy
checklist.
