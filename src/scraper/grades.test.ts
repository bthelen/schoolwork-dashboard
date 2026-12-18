import { describe, expect, it } from 'vitest';
import { courseKey, currentGradeLinks, hasGrade, linkForCourse, type GradeLink } from './grades.js';

const link = (course: string, section: string, period: string, grade: string): GradeLink => ({
  id: `sectionIndex=${section},gradeTypeIndex=${period},courseIndex=${course},calendarIndex=1,gradeIndex=${grade}`,
  grade,
});

describe('currentGradeLinks', () => {
  it('picks the latest 9 weeks', () => {
    const links = [link('A', '01', '1st 9 Weeks', '50'), link('A', '01', '2nd 9 Weeks', '86'), link('A', '01', '3rd 9 Weeks', '85'), link('A', '01', '4th 9 Weeks', '83')];
    expect(currentGradeLinks(links).get('01/A')?.grade).toBe('83');
  });

  it('handles several courses at once', () => {
    const links = [link('A', '01', '3rd 9 Weeks', '85'), link('A', '01', '4th 9 Weeks', '54'), link('B', '02', '3rd 9 Weeks', '84'), link('B', '02', '4th 9 Weeks', '83')];
    const current = currentGradeLinks(links);
    expect([...current.values()].map((l) => l.grade)).toEqual(['54', '83']);
  });

  it('does not depend on document order', () => {
    const links = [link('A', '01', '4th 9 Weeks', '90'), link('A', '01', '2nd 9 Weeks', '70')];
    expect(currentGradeLinks(links).get('01/A')?.grade).toBe('90');
  });

  it('ignores blank cells for later periods', () => {
    const links = [link('A', '01', '3rd 9 Weeks', '85'), link('A', '01', '4th 9 Weeks', '  ')];
    expect(currentGradeLinks(links).get('01/A')?.grade).toBe('85');
  });

  it('reports no grade when the latest entry is NG, even if an earlier period had one', () => {
    const links = [link('A', '01', '3rd 9 Weeks', '85'), link('A', '01', '4th 9 Weeks', 'NG')];
    const current = currentGradeLinks(links);
    expect(hasGrade(current.get('01/A'))).toBe(false);
  });

  it('ignores semester exam, semester average and year average columns', () => {
    const links = [link('A', '01', '2nd 9 Weeks', '73'), link('A', '01', 'Sem 1 Exam', '60'), link('A', '01', 'Sem 1 Average', '82'), link('A', '01', 'Year Average', '88')];
    expect(currentGradeLinks(links).get('01/A')?.grade).toBe('73');
  });

  it('ignores progress report cells', () => {
    expect(currentGradeLinks([link('A', '01', '4th Progress', '49')]).size).toBe(0);
  });

  it('keeps courses separate by section + course', () => {
    const links = [link('A', '01', '4th 9 Weeks', '90'), link('A', '02', '4th 9 Weeks', '60')];
    const current = currentGradeLinks(links);
    expect(current.get('01/A')?.grade).toBe('90');
    expect(current.get('02/A')?.grade).toBe('60');
  });
});

describe('hasGrade / courseKey', () => {
  it('only counts numeric grades', () => {
    expect(hasGrade({ id: 'x', grade: '100' })).toBe(true);
    expect(hasGrade({ id: 'x', grade: 'NG' })).toBe(false);
    expect(hasGrade(undefined)).toBe(false);
  });
  it('reads section and course regardless of field order', () => {
    expect(courseKey('courseIndex=3004.P000.Y,x=1,sectionIndex=01')).toBe('01/3004.P000.Y');
  });
});

describe('linkForCourse', () => {
  const links = currentGradeLinks([link('5201.R300.Y', '05', '4th 9 Weeks', '100'), link('3004.P000.Y', '01', '4th 9 Weeks', '54')]);

  it('matches on section + course code', () => {
    expect(linkForCourse(links, '01', '3004.P000.Y', 1)?.grade).toBe('54');
  });
  it('falls back to the section when the schedule lists a different course code', () => {
    const found = linkForCourse(links, '05', '5202.R300.Y', 1);
    expect(found?.grade).toBe('100');
    expect(found?.id).toContain('courseIndex=5201.R300.Y');
  });
  it('does not fall back when two rows share the section', () => {
    expect(linkForCourse(links, '05', '5202.R300.Y', 2)).toBeUndefined();
  });
  it('finds nothing for a section with no grades', () => {
    expect(linkForCourse(links, '09', '9999.X', 1)).toBeUndefined();
  });
});
