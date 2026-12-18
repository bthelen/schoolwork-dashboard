import * as cheerio from 'cheerio';
import type { AccountType } from '../auth/session.js';
import type { Assignment, Child, Course, Snapshot } from '../domain/types.js';
import { currentGradeLinks, hasGrade, linkForCourse, type GradeLink } from './grades.js';

/**
 * HTTP scraper: replays Frontline's form posts with fetch and parses the HTML with cheerio.
 * Supports both Parent Self-Serve (multiple students) and Student Self-Serve (single student).
 * See docs/http-scraper.md for how the site behaves.
 */

export interface Credentials {
  user: string;
  pass: string;
  accountType?: AccountType;
}

/** Raised when Frontline rejects the username/password (invalid login or changed password). */
export class FrontlineAuthError extends Error {
  constructor(message = 'Invalid Frontline username or password') {
    super(message);
    this.name = 'FrontlineAuthError';
  }
}

const BASE = 'https://austin.erp.frontlineeducation.com/selfserve/';
const BASE_ORIGIN = new URL(BASE).origin;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
type Page = cheerio.CheerioAPI;
type Fields = Record<string, string>;

/** Resolve a Frontline path/redirect and refuse any cross-origin or non-HTTPS target so session cookies never leak. */
export const resolveFrontlineUrl = (target: string, base = BASE): string => {
  const resolved = new URL(target, base);
  if (resolved.origin !== BASE_ORIGIN) throw new Error(`Refusing cross-origin redirect to ${resolved.origin}`);
  return resolved.href;
};

/** MM-DD-YYYY -> YYYY-MM-DD ('' if unparseable) */
export const isoDate = (s: string): string => {
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  return m ? `${m[3]}-${m[1]}-${m[2]}` : '';
};

/** Grade Book shows "85(85.0%)" / "PRF(90.0%)": keep only the value Frontline entered. */
export const cleanGradeValue = (s: string): string => s.replace(/\s*\(.*\)\s*$/, '').trim();

/** application/x-www-form-urlencoded in ISO-8859-1, which is what Frontline's pages post (grade link ids contain a Latin-1 NBSP). */
export const formEncode = (fields: Fields): string => {
  const enc = (s: string) =>
    [...s].map((ch) => {
      if (/[A-Za-z0-9*\-._]/.test(ch)) return ch;
      if (ch === ' ') return '+';
      const c = ch.charCodeAt(0);
      if (c > 255) throw new Error(`Cannot encode ${JSON.stringify(ch)} as ISO-8859-1`);
      return '%' + c.toString(16).toUpperCase().padStart(2, '0');
    }).join('');
  return Object.entries(fields).map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
};

/** Apply Set-Cookie headers to a simple cookie jar, ignoring malformed headers and honoring cookie deletions. */
export const applySetCookies = (jar: Map<string, string>, headers: string[], nowMs = Date.now()): void => {
  for (const c of headers) {
    const [kv = '', ...attrs] = c.split(';');
    const i = kv.indexOf('=');
    if (i <= 0) continue;
    const name = kv.slice(0, i).trim();
    if (!name) continue;
    const value = kv.slice(i + 1).trim();

    let expired = false;
    for (const rawAttr of attrs) {
      const attr = rawAttr.trim();
      const eq = attr.indexOf('=');
      if (eq <= 0) continue;
      const ak = attr.slice(0, eq).trim().toLowerCase();
      const av = attr.slice(eq + 1).trim();
      if (ak === 'max-age') {
        const secs = Number(av);
        if (!Number.isNaN(secs) && secs <= 0) expired = true;
      } else if (ak === 'expires') {
        const expMs = Date.parse(av);
        if (!Number.isNaN(expMs) && expMs <= nowMs) expired = true;
      }
    }

    if (expired) jar.delete(name);
    else jar.set(name, value);
  }
};

/** One logged-in conversation with Frontline: cookie jar plus the redirect handling fetch will not do for us. */
class Session {
  private jar = new Map<string, string>();
  private last = BASE;

  async request(method: 'GET' | 'POST', path: string, body?: Fields): Promise<Page> {
    let url = resolveFrontlineUrl(path, BASE);
    for (let hop = 0; hop < 10; hop++) {
      const res = await fetch(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        headers: {
          'user-agent': UA,
          accept: 'text/html,*/*;q=0.8',
          referer: this.last,
          cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: body ? formEncode(body) : undefined,
      });
      applySetCookies(this.jar, res.headers.getSetCookie());
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        url = resolveFrontlineUrl(loc, url);
        method = 'GET';
        body = undefined;
        continue;
      }
      const html = await res.text();
      this.last = url;
      if (res.status >= 400) throw new Error(`Frontline returned HTTP ${res.status} for ${new URL(url).pathname}`);
      return cheerio.load(html);
    }
    throw new Error('Too many redirects from Frontline');
  }
}

const pageTitle = ($: Page) => $('.pageTitle').first().text().trim();
/** Every page's own JS would post these: the hidden inputs of its SmartForm. */
export const formFields = ($: Page): Fields => {
  const f: Fields = {};
  $('form[name="SmartForm"] input').each((_, el) => {
    const name = $(el).attr('name');
    if (name) f[name] = $(el).attr('value') ?? '';
  });
  return f;
};
/** Detect when Frontline returned the Sign-On form (invalid credentials or expired session). */
export const isLoginPage = ($: Page): boolean =>
  $('input[name="userPassword"]').length > 0 || /sign[\s-]?on|log\s*in/i.test(pageTitle($));

/** Fail loudly, with the title we landed on, when a step did not reach the page we expect. */
const expectPage = ($: Page, title: RegExp): Page => {
  if (isLoginPage($)) throw new FrontlineAuthError('Frontline session expired; please sign in again');
  if (!title.test(pageTitle($))) throw new Error(`Expected page ${title}, got "${pageTitle($) || 'unknown'}"`);
  return $;
};
const cellTexts = ($: Page, tr: Parameters<Page>[0]) => $(tr).children('td').map((_, c) => $(c).text().trim().replace(/\s+/g, ' ')).get();

export interface Student { index: number; locId: string; localId: string; name: string; school: string }

export const parseStudents = ($: Page): Student[] =>
  $('tr[locId]').toArray().map((tr, index) => {
    const c = cellTexts($, tr);
    // cheerio lowercases attribute names, so 'locId' would read as undefined
    return { index, locId: $(tr).attr('locid') ?? '', localId: c[0] ?? '', name: c[2] ?? '', school: c[4] ?? '' };
  }).filter((s) => /^\d+$/.test(s.localId));

export const parseReportCard = ($: Page) => {
  const localIdTd = $('td').toArray().find((c) => /^Local ID:\s*\d+/.test($(c).text().trim()));
  const localId = localIdTd ? $(localIdTd).text().trim().match(/^Local ID:\s*(\d+)/)?.[1] ?? null : null;
  const bannerCells = localIdTd ? $(localIdTd).closest('table').find('td').toArray().map((c) => $(c).text().trim()) : [];
  const bannerName = bannerCells.find((t) => /^[^,]+,\s+\S+/.test(t)) ?? null;
  const nickname =
    bannerName?.match(/\(([\w-]+)\)\s*$/)?.[1] ??
    $('td').toArray().map((c) => $(c).text().trim().match(/^[^,]+, .*\((\w+)\)$/)?.[1]).find(Boolean) ??
    null;
  const studentName = nickname ?? bannerName?.split(',')[1]?.trim().split(/\s+/)[0] ?? null;
  const school = bannerCells.find((t) => /\b(school|high|middle|elementary|academy|campus)\b/i.test(t) && !/^Local ID:/i.test(t)) ?? '';
  const gradeCells: GradeLink[] = $('a[id*="gradeIndex="]').toArray().map((a) => ({ id: $(a).attr('id') ?? '', grade: $(a).text().trim() }));
  const courseRows = $('tr').toArray().map((tr) => cellTexts($, tr))
    .filter((c) => c.length >= 6 && /^\w{4}\.\S+$/.test(c[0] ?? '') && (c[2] ?? '').includes(','));
  return { localId, nickname, studentName, school, gradeCells, courseRows, fields: formFields($) };
};

export const parseGradeBookHeading = ($: Page): string | undefined =>
  $('td').toArray().map((c) => $(c).text().trim()).find((t) => / - /.test(t) && /^\w{4}\./.test(t));

type LoginResult =
  | { mode: 'parent'; session: Session; students: Student[] }
  | { mode: 'student'; session: Session; landing: Page };

const login = async (creds: Credentials): Promise<LoginResult> => {
  const session = new Session();
  const parentFlag = (creds.accountType ?? 'parent') === 'parent' ? 'true' : 'false';
  await session.request('GET', `EntryPointHomeAction.do?parent=${parentFlag}`);
  const form = await session.request('GET', `HomeLoginAction.do?parent=${parentFlag}&teamsStaffUser=N`);
  const $ = await session.request('POST', 'SignOnLoginAction.do', {
    ...formFields(form),
    userLoginId: creds.user,
    userPassword: creds.pass,
  });
  if (isLoginPage($)) throw new FrontlineAuthError();

  if (/^My Students$/.test(pageTitle($))) {
    const students = parseStudents($);
    if (students.length === 0) throw new Error('No students found after login');
    return { mode: 'parent', session, students };
  }
  if ($('form[name="SmartForm"]').length === 0) {
    throw new Error(`Unexpected page after login: "${pageTitle($) || 'unknown'}"`);
  }
  return { mode: 'student', session, landing: $ };
};

/** Fast credential check (~1 s): verifies Frontline accepts the login without scraping every grade book. */
export const verifyFrontlineLogin = async (creds: Credentials): Promise<void> => {
  await login(creds);
};

export const readGradeBook = ($: Page) => {
  const rows: { category: string; head: string[]; cells: string[] }[] = [];
  $('.tablePanelContainer').each((_, panel) => {
    const category = $(panel).find('.sst-title').first().contents().first().text().trim();
    const body = $(panel).find('tbody[id$="BodyTable"]').first();
    const table = body.closest('table');
    if (!body.length || !table.length) return;
    const head = table.find('thead th').map((_, th) => $(th).text().trim()).get();
    body.find('tr').each((_, tr) => { rows.push({ category, head, cells: $(tr).children().map((_, c) => $(c).text().trim()).get() }); });
  });
  return rows;
};

export const toAssignments = (rows: ReturnType<typeof readGradeBook>): Assignment[] =>
  rows
    .filter((r) => r.cells.length === r.head.length)
    .map((r) => {
      const col = (name: string) => r.cells[r.head.indexOf(name)] ?? '';
      return {
        title: col('Assignment Name'),
        category: r.category,
        assignDate: isoDate(col('Assign Date')),
        dueDate: isoDate(col('Due Date')),
        gradeValue: cleanGradeValue(col('Grade Value')),
        maxValue: Number(col('Maximum Value')) || null,
      };
    });

const scrapeCoursesFromReportCard = async (
  session: Session,
  openReportCard: () => Promise<Page>,
  card: Page,
  parsed: ReturnType<typeof parseReportCard>,
): Promise<Course[]> => {
  const links = currentGradeLinks(parsed.gradeCells);
  const courses: Course[] = [];
  let gradeBookOpen = false;
  for (const [code = '', section = '', teacher = '', desc = ''] of parsed.courseRows) {
    const link = linkForCourse(links, section, code, parsed.courseRows.filter((r) => r[1] === section).length);
    const course: Course = { name: desc, section, teacher, currentGrade: null, assignments: [] };
    courses.push(course);
    if (!hasGrade(link)) continue; // NG: nothing entered yet

    course.currentGrade = Number.parseFloat(link.grade);
    // once a grade book has been opened the server ignores the next key until Report Cards is loaded again
    if (gradeBookOpen) expectPage(await openReportCard(), /^Student Report Card Grades$/);
    const book = expectPage(await session.request('POST', 'PSSViewGradeBookEntriesAction.do', { ...parsed.fields, gradeBookKey: link.id }), /^Grade Book$/);
    gradeBookOpen = true;
    const heading = parseGradeBookHeading(book);
    if (!heading?.startsWith(`${code}/${section}`)) throw new Error(`Opened the wrong grade book for ${code}/${section}: "${heading ?? 'unknown'}"`);
    course.name = heading.replace(/^\S+\s+-\s+/, '');
    course.assignments = toAssignments(readGradeBook(book));
  }
  return courses;
};

const scrapeStudent = async (session: Session, s: Student): Promise<Child> => {
  // the selection is server-side state: it only sticks when made from the "My Students" page
  const list = expectPage(await session.request('GET', 'ViewStudentListAction.do'), /^My Students$/);
  const sel = { selectedIndexId: String(s.index), selectedTable: 'table', studentLocId: s.locId };
  const changed = await session.request('POST', 'ViewStudentListChangeTabDisplayAction.do', { ...formFields(list), ...sel });
  const openReportCard = () => session.request('POST', 'PSSViewReportCardsAction.do', { ...formFields(changed), ...sel });
  const card = expectPage(await openReportCard(), /^Student Report Card Grades$/);

  const parsed = parseReportCard(card);
  if (parsed.localId !== s.localId) throw new Error(`Selected the wrong student: wanted ${s.localId}, got ${parsed.localId ?? 'none'}`);
  const courses = await scrapeCoursesFromReportCard(session, openReportCard, card, parsed);
  return { id: s.localId, name: parsed.nickname ?? s.name.split(', ')[1] ?? s.name, school: s.school, courses };
};

const scrapeDirectStudent = async (session: Session, landing: Page, fallbackName: string): Promise<Child> => {
  const openReportCard = () => session.request('POST', 'PSSViewReportCardsAction.do', formFields(landing));
  const card = /^Student Report Card Grades$/.test(pageTitle(landing))
    ? landing
    : expectPage(await openReportCard(), /^Student Report Card Grades$/);
  const parsed = parseReportCard(card);
  const courses = await scrapeCoursesFromReportCard(session, openReportCard, card, parsed);
  return {
    id: parsed.localId ?? fallbackName,
    name: parsed.studentName ?? fallbackName,
    school: parsed.school,
    courses,
  };
};

/**
 * Scrape Frontline for a parent account (one login per child, in parallel) or a student account (single session).
 */
export const scrapeFrontlineHttp = async (creds: Credentials): Promise<Snapshot> => {
  const first = await login(creds);
  if (first.mode === 'student') {
    const child = await scrapeDirectStudent(first.session, first.landing, creds.user);
    return { scrapedAt: new Date().toISOString(), children: [child] };
  }
  const children = await Promise.all(first.students.map(async (s, i) => {
    if (i === 0) return scrapeStudent(first.session, s);
    const next = await login(creds);
    if (next.mode !== 'parent') throw new Error('Expected parent student list on parallel login');
    return scrapeStudent(next.session, s);
  }));
  return { scrapedAt: new Date().toISOString(), children };
};
