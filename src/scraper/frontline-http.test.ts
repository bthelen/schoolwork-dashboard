import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import {
  applySetCookies,
  cleanGradeValue,
  formEncode,
  formFields,
  isLoginPage,
  isoDate,
  parseGradeBookHeading,
  parseReportCard,
  parseStudents,
  readGradeBook,
  resolveFrontlineUrl,
  toAssignments,
} from './frontline-http.js';

describe('cleanGradeValue', () => {
  it.each([
    ['85(85.0%)', '85'],
    ['PRF(90.0%)', 'PRF'],
    ['39(79.5%)', '39'],
    ['100(100.%)', '100'],
    ['85', '85'],
    ['PND', 'PND'],
    ['msg', 'msg'],
    ['', ''],
    ['  0 (0.0%) ', '0'],
  ])('%j -> %j', (raw, expected) => expect(cleanGradeValue(raw)).toBe(expected));
});

describe('isoDate', () => {
  it('converts MM-DD-YYYY and rejects junk', () => {
    expect(isoDate('10-19-2026')).toBe('2026-10-19');
    expect(isoDate('')).toBe('');
    expect(isoDate('2026-10-19')).toBe('');
  });
});

describe('formEncode', () => {
  it('encodes like a browser form post: spaces as +, reserved characters as %XX', () => {
    expect(formEncode({ a: 'x y', 'b c': 'k=v,1' })).toBe('a=x+y&b+c=k%3Dv%2C1');
  });
  it('sends a non-breaking space as the Latin-1 byte %A0, not UTF-8', () => {
    expect(formEncode({ k: 'Teacher^ One' })).toBe('k=Teacher%5E%A0One');
  });
  it('refuses characters ISO-8859-1 cannot represent instead of sending garbage', () => {
    expect(() => formEncode({ k: '☃' })).toThrow(/ISO-8859-1/);
  });
});

describe('resolveFrontlineUrl', () => {
  it('resolves relative and same-origin HTTPS Frontline URLs', () => {
    expect(resolveFrontlineUrl('SignOnLoginAction.do'))
      .toBe('https://austin.erp.frontlineeducation.com/selfserve/SignOnLoginAction.do');
    expect(resolveFrontlineUrl('/selfserve/ViewStudentListAction.do'))
      .toBe('https://austin.erp.frontlineeducation.com/selfserve/ViewStudentListAction.do');
  });

  it('refuses cross-origin hosts and HTTP downgrades', () => {
    expect(() => resolveFrontlineUrl('https://evil.example.com/steal')).toThrow(/cross-origin/);
    expect(() => resolveFrontlineUrl('http://austin.erp.frontlineeducation.com/selfserve/x')).toThrow(/cross-origin/);
  });
});

describe('applySetCookies', () => {
  const now = Date.parse('2026-10-24T18:00:00Z');

  it('stores valid cookies and skips malformed headers', () => {
    const jar = new Map<string, string>();
    applySetCookies(jar, [
      'JSESSIONID=abc123; Path=/; HttpOnly',
      'token=a=b=c; Path=/',
      'malformed-no-equals',
      '=missing-name',
    ], now);
    expect([...jar.entries()]).toEqual([
      ['JSESSIONID', 'abc123'],
      ['token', 'a=b=c'],
    ]);
  });

  it('deletes cookies expired by Max-Age or Expires while keeping future ones', () => {
    const jar = new Map<string, string>([['a', '1'], ['b', '2'], ['c', '3']]);
    applySetCookies(jar, [
      'a=; Max-Age=0; Path=/',
      'b=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
      'c=updated; Expires=Sun, 25 Oct 2026 18:00:00 GMT; Path=/',
    ], now);
    expect([...jar.entries()]).toEqual([['c', 'updated']]);
  });
});

describe('HTML parsers', () => {
  it('reads SmartForm hidden inputs', () => {
    const $ = cheerio.load(`
      <form name="SmartForm">
        <input type="hidden" name="selectedIndexId" value="0">
        <input type="hidden" name="emptyVal">
        <input type="hidden" value="ignored-no-name">
      </form>
    `);
    expect(formFields($)).toEqual({ selectedIndexId: '0', emptyVal: '' });
  });

  it('parses students from My Students table', () => {
    const $ = cheerio.load(`
      <table>
        <tr locId="LOC-0"><td>Header</td><td>x</td><td>Name</td><td>x</td><td>School</td></tr>
        <tr locId="LOC-1"><td>1001</td><td>A</td><td>Smith, Alexander</td><td>7</td><td>Middle School</td></tr>
        <tr locId="LOC-2"><td>1002</td><td>A</td><td>Smith, Samuel</td><td>5</td><td>Elementary</td></tr>
      </table>
    `);
    expect(parseStudents($)).toEqual([
      { index: 1, locId: 'LOC-1', localId: '1001', name: 'Smith, Alexander', school: 'Middle School' },
      { index: 2, locId: 'LOC-2', localId: '1002', name: 'Smith, Samuel', school: 'Elementary' },
    ]);
  });

  it('detects login pages vs authenticated pages', () => {
    expect(isLoginPage(cheerio.load('<form><input name="userPassword" type="password"></form>'))).toBe(true);
    expect(isLoginPage(cheerio.load('<div class="pageTitle">Parent Sign On</div>'))).toBe(true);
    expect(isLoginPage(cheerio.load('<div class="pageTitle">My Students</div>'))).toBe(false);
    expect(isLoginPage(cheerio.load('<div class="pageTitle">Student Report Card Grades</div>'))).toBe(false);
  });

  it('parses Report Card banner, nickname for any surname, grade links, and course rows', () => {
    const $ = cheerio.load(`
      <form name="SmartForm"><input type="hidden" name="pageToken" value="p1"></form>
      <table>
        <tr><td>Local ID: 1001</td><td>Smith, Alexander (Alex)</td><td>Sample Middle School</td></tr>
      </table>
      <table>
        <tr>
          <td>3004.P000.Y</td><td>01</td><td>Doe, Jane</td><td>Algebra I</td><td>P1</td><td>Rm 101</td>
        </tr>
        <tr>
          <td>NotACourse</td><td>02</td><td>Doe, Jane</td><td>Ignored</td><td>P2</td><td>Rm 102</td>
        </tr>
      </table>
      <a id="sectionIndex=01,gradeTypeIndex=2nd 9 Weeks,courseIndex=3004.P000.Y,gradeIndex=92">92</a>
    `);
    const parsed = parseReportCard($);
    expect(parsed.localId).toBe('1001');
    expect(parsed.nickname).toBe('Alex');
    expect(parsed.studentName).toBe('Alex');
    expect(parsed.school).toBe('Sample Middle School');
    expect(parsed.fields).toEqual({ pageToken: 'p1' });
    expect(parsed.gradeCells).toEqual([
      { id: 'sectionIndex=01,gradeTypeIndex=2nd 9 Weeks,courseIndex=3004.P000.Y,gradeIndex=92', grade: '92' },
    ]);
    expect(parsed.courseRows).toEqual([['3004.P000.Y', '01', 'Doe, Jane', 'Algebra I', 'P1', 'Rm 101']]);
  });

  it('extracts first name from Report Card banner when student has no parenthesized nickname', () => {
    const $ = cheerio.load(`
      <table>
        <tr><td>Local ID: 2002</td><td>Garcia, Maya Elena</td><td>Austin High School</td></tr>
      </table>
    `);
    const parsed = parseReportCard($);
    expect(parsed.localId).toBe('2002');
    expect(parsed.nickname).toBeNull();
    expect(parsed.studentName).toBe('Maya');
    expect(parsed.school).toBe('Austin High School');
  });

  it('parses Grade Book heading and assignment categories', () => {
    const $ = cheerio.load(`
      <table><tr><td>3004.P000.Y/01 - Algebra I Honors</td></tr></table>
      <div class="tablePanelContainer">
        <div class="sst-title">Formative <span>(40%)</span></div>
        <table>
          <thead><tr><th>Assignment Name</th><th>Assign Date</th><th>Due Date</th><th>Grade Value</th><th>Maximum Value</th></tr></thead>
          <tbody id="cat1BodyTable">
            <tr><td>Quiz 1</td><td>10-01-2026</td><td>10-05-2026</td><td>85(85.0%)</td><td>100</td></tr>
            <tr><td>Essay</td><td>10-10-2026</td><td></td><td>msg</td><td></td></tr>
            <tr><td colspan="5">No other rows</td></tr>
          </tbody>
        </table>
      </div>
      <div class="tablePanelContainer">
        <div class="sst-title">Summative</div>
        <table>
          <thead><tr><th>Assignment Name</th><th>Assign Date</th><th>Due Date</th><th>Grade Value</th><th>Maximum Value</th></tr></thead>
          <tbody id="cat2BodyTable">
            <tr><td>Unit Test</td><td>10-12-2026</td><td>10-20-2026</td><td>PRF(90.0%)</td><td>100</td></tr>
          </tbody>
        </table>
      </div>
    `);
    expect(parseGradeBookHeading($)).toBe('3004.P000.Y/01 - Algebra I Honors');
    expect(toAssignments(readGradeBook($))).toEqual([
      { title: 'Quiz 1', category: 'Formative', assignDate: '2026-10-01', dueDate: '2026-10-05', gradeValue: '85', maxValue: 100 },
      { title: 'Essay', category: 'Formative', assignDate: '2026-10-10', dueDate: '', gradeValue: 'msg', maxValue: null },
      { title: 'Unit Test', category: 'Summative', assignDate: '2026-10-12', dueDate: '2026-10-20', gradeValue: 'PRF', maxValue: 100 },
    ]);
  });
});
