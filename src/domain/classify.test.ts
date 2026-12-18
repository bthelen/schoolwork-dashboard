import { describe, expect, it } from 'vitest';
import { addDays, bucketize, classify } from './classify.js';
import type { Assignment, Course } from './types.js';

const TODAY = '2026-10-24';
const a = (gradeValue: string, dueDate: string, title = 'A'): Assignment => ({
  title, category: 'Formative', assignDate: '2026-10-01', dueDate, gradeValue, maxValue: 100,
});

describe('classify', () => {
  it.each([
    ['msg', '2026-10-20', 'not-turned-in'],
    ['MSG', '2026-10-20', 'not-turned-in'],
    ['', '2026-10-23', 'awaiting-status'],
    ['', '2026-10-24', 'upcoming'],
    ['', '2026-10-30', 'upcoming'],
    ['', '', 'upcoming'],
    ['PND', '2026-10-19', 'awaiting-status'],
    ['PRF', '2026-10-14', 'graded'],
    ['85', '2026-10-19', 'graded'],
    ['0', '2026-10-19', 'graded'],
    ['85(85.0%)', '2026-10-19', 'graded'],
    ['XYZ', '2026-10-19', 'unknown'],
  ])('grade %j due %s -> %s', (grade, due, expected) => {
    expect(classify(a(grade, due), TODAY)).toBe(expected);
  });
});

describe('addDays', () => {
  it('crosses month and year boundaries', () => {
    expect(addDays('2026-10-24', 7)).toBe('2026-10-31');
    expect(addDays('2026-12-28', 7)).toBe('2027-01-04');
  });
});

describe('bucketize', () => {
  const course: Course = {
    name: 'Math', section: '01', teacher: 'T', currentGrade: 90,
    assignments: [
      a('msg', '2026-10-10', 'missing'),
      a('', '2026-10-20', 'awaiting'),
      a('XYZ', '2026-10-21', 'weird'),
      a('', '2026-10-31', 'soon'),
      a('', '2026-11-01', 'later'),
      a('', '', 'undated'),
      a('90', '2026-10-05', 'old graded'),
      a('95', '2026-10-15', 'new graded'),
      a('80', '', 'undated graded'),
    ],
  };
  const b = bucketize([course], TODAY);
  it('fills each bucket', () => {
    expect(b.notTurnedIn.map((x) => x.title)).toEqual(['missing']);
    expect(b.awaitingStatus.map((x) => x.title)).toEqual(['awaiting', 'weird']);
    expect(b.dueThisWeek.map((x) => x.title)).toEqual(['soon']);
    expect(b.later.map((x) => x.title)).toEqual(['later', 'undated']);
  });
  it('lists graded work most recent first, undated last', () => {
    expect(b.graded.map((x) => x.title)).toEqual(['new graded', 'old graded', 'undated graded']);
  });
});
