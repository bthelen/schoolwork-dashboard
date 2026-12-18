/** One grade cell on Report Cards: a course's grade in one column (9 weeks, semester exam, semester or year average). */
export interface GradeLink {
  id: string; // encodes sectionIndex, courseIndex and gradeTypeIndex (e.g. "2nd 9 Weeks"), field order varies
  grade: string; // cell text: a number, "NG" (no grades entered) or blank
}

/** Section + course, the key the course rows use. */
export const courseKey = (id: string): string =>
  (id.match(/sectionIndex=([^,]*)/)?.[1] ?? '') + '/' + (id.match(/courseIndex=([^,]*)/)?.[1] ?? '');

/** 1-4 for the "Nth 9 Weeks" columns, null for exam, semester and year columns. */
const nineWeeks = (id: string): number | null => {
  const m = id.match(/gradeTypeIndex=(\d+)\w* 9 Weeks/);
  return m ? Number(m[1]) : null;
};

/**
 * The course's current grade is its latest 9 weeks that has any entry; semester and year columns are ignored. Red only
 * means "average still in progress, not final", so it plays no part. If that latest entry is "NG", nothing has been
 * graded yet and the course has no current grade. Progress Reports is deliberately not used: its figures are frozen
 * checkpoints that lag the live average and its grade books stop at the checkpoint date.
 */
export const currentGradeLinks = (links: GradeLink[]): Map<string, GradeLink> => {
  const current = new Map<string, GradeLink>();
  for (const link of links) {
    const term = nineWeeks(link.id);
    if (term == null || !link.grade.trim()) continue;
    const key = courseKey(link.id);
    const seen = current.get(key);
    if (!seen || term >= nineWeeks(seen.id)!) current.set(key, link);
  }
  return current;
};

export const hasGrade = (link: GradeLink | undefined): link is GradeLink => !!link && /^\d/.test(link.grade.trim());

/**
 * The grade cell for a course row. The schedule table and the grade links normally agree on section + course code, but
 * not always: a band course is listed as 5202.R300.Y while its grades are filed under 5201.R300.Y (and 6015.R00B.X vs
 * 6015.R00A.X). When the exact key is missing, fall back to the one graded course in that section, but only if the row
 * is the only one in its section, so a grade can never be attached to the wrong course.
 */
export const linkForCourse = (links: Map<string, GradeLink>, section: string, code: string, rowsInSection: number): GradeLink | undefined => {
  const exact = links.get(`${section}/${code}`);
  if (exact || rowsInSection !== 1) return exact;
  const sameSection = [...links].filter(([key]) => key.startsWith(`${section}/`)).map(([, link]) => link);
  return sameSection.length === 1 ? sameSection[0] : undefined;
};
