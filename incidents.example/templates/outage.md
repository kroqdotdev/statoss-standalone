---
# A template, in templates/ inside the incidents folder. It becomes a
# template in the dashboard, for every page unless it names one: the
# title, impact, monitors and first update fill in a new incident there.
# A name a page does not have is left out.
title: Service outage
started: 2027-01-01T00:00:00Z
impact: major
monitors:
  - name: API health
    state: major
updates:
  - at: 2027-01-01T00:00:00Z
    status: investigating
    body: We are looking into reports that the service is not responding.
---
