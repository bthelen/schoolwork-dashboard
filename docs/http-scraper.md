# Scraping Frontline without a browser

Implemented in `src/scraper/frontline-http.ts` (fetch + cookie jar + cheerio). It replaced the original Playwright scraper
after producing byte-identical Snapshots in every comparison run, in about 10 s (two parallel sessions) instead of 63 s locally,
and was confirmed working from Cloud Run. The notes below came from the original spike.

## How Frontline behaves
- Plain server-rendered form posts. No CSRF/ViewState token, no JS-built data: every page's data is in the HTML response.
- Flow (Parent Self-Serve): GET `EntryPointHomeAction.do?parent=true` (cookies) -> GET `HomeLoginAction.do?parent=true&teamsStaffUser=N`
  -> POST `SignOnLoginAction.do` (SmartForm hidden fields + `userLoginId`, `userPassword`)
  -> GET `ViewStudentListAction.do` ("My Students") -> POST `ViewStudentListChangeTabDisplayAction.do`
  (`selectedIndexId=<row>`, `selectedTable=table`, `studentLocId=<row's locId attr>`)
  -> POST `PSSViewReportCardsAction.do` (same fields) -> POST `PSSViewGradeBookEntriesAction.do` (`gradeBookKey=<grade link id>`).
- Flow (Student Self-Serve): `parent=false` skips `"My Students"` and lands directly on the student's tabs page, from which `PSSViewReportCardsAction.do` is posted directly.
- Every POST sends the page's SmartForm hidden inputs plus the overrides above.
- Gotcha 1: forms post as ISO-8859-1. Grade link ids contain a Latin-1 NBSP, which must go out as `%A0`, not UTF-8 `%C2%A0`.
  Wrong encoding returns an empty Grade Book page, with no error.
- Gotcha 2: the server tracks the current page. After one grade book is open, further `gradeBookKey`s are silently ignored
  (it keeps returning the first course) until Report Cards is loaded again (about 1 s each, server side; a grade book is about 0.1 s).
- Gotcha 3: selecting a student only works from "My Students"; go back with GET `ViewStudentListAction.do` first.
- Imperva/Incapsula cookies are set but did not block a Node `fetch` with a browser User-Agent.

- Gotcha 4: use Report Cards, not Progress Reports. Progress Reports (PR1..PR8) are checkpoints: their grades and grade
  books freeze while the live 9-week average and assignment list move on. The current grade is the latest `N 9 Weeks`
  column with an entry (`src/scraper/grades.ts`); semester exam, semester and year average columns are ignored. Red only
  marks an average still in progress.
- Gotcha 5: the schedule row and the grade links may use different course codes for the same section (`5202.R300.Y` vs
  `5201.R300.Y`, `6015.R00B.X` vs `6015.R00A.X`). The Grade Book heading uses the schedule row's code. `linkForCourse` matches
  on section when the exact key is missing and the row is alone in its section.
- Gotcha 6: cheerio lowercases attribute names, so read the row's `locId` as `attr('locid')`.

## Cost model
login 0.8 s + per student (select 0.2 s + Report Cards 1.1 s + ~1.2 s per course) -> about 12 s per child serially,
so independent sessions per child run in parallel (about 10 s total). Both children logged in at once worked.

## Risks
1. Incapsula could start challenging plain-HTTP clients. It does not today, locally or from Cloud Run.
2. Concurrent logins as the same user work today; if Frontline starts throttling them, run the children one after another.
3. Markup changes break the parser; `expectPage()` checks the page title at every step so failures surface clearly.

## Running locally
Run `npm run scrape`. Each scrape in the server logs `scrape ok seconds=<n>` (or `scrape failed seconds=<n>`).
