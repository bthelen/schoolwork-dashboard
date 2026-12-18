# Schoolwork Dashboard

## Problem Statement

Keeping track of a student's schoolwork across multiple classes is tedious in Frontline.

Frontline is the source of truth for grades and assignments, but its UI requires clicking into each enrolled course individually to see grades, due dates, and missing assignments.

This app provides a single dashboard view per student showing overall status across all courses, prioritizing what has not been turned in, what is due within a week, what is awaiting a grade, and what has already been graded.

## Data Sources
 
### Frontline
* URL: https://austin.erp.frontlineeducation.com/selfserve/EntryPointHomeAction.do?parent=true (and `parent=false` for Student Self-Serve)
* Users sign in with their own Austin ISD Frontline credentials; `FRONTLINE_USER` / `FRONTLINE_PASS` are only used locally for `npm run scrape` and optional dev sign-in.

#### Findings from scraper spike (2026-10-24)
* Login is a plain form (no MFA): landing page -> "Sign-in" -> `userLoginId` / `userPassword` -> click "Sign On" (Enter does not submit).
* "My Students" lists all linked students for a parent account; selecting one enables tabs (Attendance, Report Cards, Progress Reports, Schedule, ...). Student accounts land directly on their own tabs.
* **Grades come from Report Cards**, not Progress Reports. Report Cards has columns NW1, NW2, S1 exam, S1 average, NW3, NW4, S2 exam, S2 average (and a year average for middle school). The dashboard shows only the current 9 weeks: the latest `9 Weeks` column with an entry (red just means still in progress; `NG` = no grades entered yet). Clicking a grade opens that 9 weeks' Grade Book (`PSSViewGradeBookEntriesAction.do`). Progress Reports holds frozen checkpoint figures whose grades and assignment lists lag the live ones.
* Each grade link's `id` encodes sectionIndex, courseIndex and gradeTypeIndex (field order varies), so key courses on section + course. The schedule table and the grade links can disagree on the course code within a section (band: `5202.R300.Y` vs `5201.R300.Y`), so match on section when the code differs and the section has one row. Only the current 9 weeks' Grade Book is read, so assignments from earlier 9 weeks are not shown.
* No browser is needed: the site is plain server-rendered form posts, and the app scrapes it with `fetch` + cheerio in about 10 s (see `docs/http-scraper.md`).

#### Assignment status rules
Frontline has no "turned in" flag, so status is derived from the Grade Value:
* `msg` -> **Not turned in** (missing)
* blank, due date passed -> **Awaiting status** (not yet graded; we can't know if it was turned in)
* blank, due date in the future -> **Upcoming**
* any score or other code (e.g. `85`, `PRF`) -> **Graded**
* The dashboard prioritizes: Not turned in, Due within 7 days, Awaiting status, Graded.
* Open question: the meaning of codes seen so far such as `PND`; the full set of codes is being collected from a scan.

## Tech Stack and Requirements

* Must be deployable on a cloud preferrably Google at the lowest cost possible.  If there is a lower cost option than Google for the architecture, I would like to see the option so it can be discussed.
* Must work well on a mobile device or desktop and respond appropriately for the given client
* Must have a modern interface
* Persistence should be as lightweight as possible, for instance we should not provision a database cloud resource unless absolutely necessary.
* This should be a webapp, and the framework is not super important as long as it supports the other requirements.

## Security
* Any Austin ISD parent or student can sign in directly with their Frontline username and password; Frontline itself enforces which students each account can see.
* Credentials are never stored in a database: they are sealed inside a long-lived (~400-day, sliding-renewal) `HttpOnly`, `SameSite=Lax`, `Secure` cookie encrypted with AES-256-GCM using a key derived from `SESSION_SECRET`.
* Cached snapshots are stored per account under an opaque HMAC key, encrypted at rest with AES-256-GCM, auto-expired after 7 days in GCS, and deleted immediately on sign-out.
* Strict self-only CSP (no third-party scripts or `'unsafe-inline'`), per-IP login rate limiting, and same-origin HTTPS redirect enforcement on the scraper.