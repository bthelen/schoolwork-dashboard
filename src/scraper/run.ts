// Dev helper: scrape Frontline once and write the snapshot to fixtures/raw/snapshot.json (gitignored).
import { writeFileSync } from 'node:fs';
import type { AccountType } from '../auth/session.js';
import { scrapeFrontlineHttp } from './frontline-http.js';

const { FRONTLINE_USER, FRONTLINE_PASS, FRONTLINE_ACCOUNT_TYPE } = process.env;
if (!FRONTLINE_USER || !FRONTLINE_PASS) throw new Error('FRONTLINE_USER / FRONTLINE_PASS not set');
const accountType: AccountType = FRONTLINE_ACCOUNT_TYPE === 'student' ? 'student' : 'parent';

const t0 = performance.now();
const snapshot = await scrapeFrontlineHttp({ user: FRONTLINE_USER, pass: FRONTLINE_PASS, accountType });
console.log(`scraped in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
writeFileSync('fixtures/raw/snapshot.json', JSON.stringify(snapshot, null, 2));
for (const c of snapshot.children) {
  console.log(c.name, c.school, `${c.courses.length} courses,`, c.courses.reduce((n, x) => n + x.assignments.length, 0), 'assignments');
}
