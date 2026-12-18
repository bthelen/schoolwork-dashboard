import type { Assignment, AssignmentStatus, Buckets, ClassifiedAssignment, Course } from './types.js';

const GRADED_CODES = new Set(['prf']);
const AWAITING_CODES = new Set(['pnd']);
const MISSING_CODES = new Set(['msg']);

export const addDays = (iso: string, days: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Frontline has no "turned in" flag, so status is inferred from the raw grade value. */
export const classify = (a: Assignment, today: string): AssignmentStatus => {
  const v = a.gradeValue.trim().toLowerCase();
  if (MISSING_CODES.has(v)) return 'not-turned-in';
  if (v === '') return a.dueDate && a.dueDate < today ? 'awaiting-status' : 'upcoming';
  if (AWAITING_CODES.has(v)) return 'awaiting-status';
  if (GRADED_CODES.has(v) || /^\d+(\.\d+)?(\(.*\))?$/.test(v)) return 'graded';
  return 'unknown'; // unrecognised code: surfaced with awaiting status so it is never hidden
};

const byDueAsc = (a: ClassifiedAssignment, b: ClassifiedAssignment) => {
  if (!a.dueDate && !b.dueDate) return 0;
  if (!a.dueDate) return 1;
  if (!b.dueDate) return -1;
  return a.dueDate.localeCompare(b.dueDate);
};

const byDueDesc = (a: ClassifiedAssignment, b: ClassifiedAssignment) => {
  if (!a.dueDate && !b.dueDate) return 0;
  if (!a.dueDate) return 1;
  if (!b.dueDate) return -1;
  return b.dueDate.localeCompare(a.dueDate);
};

export const bucketize = (courses: Course[], today: string): Buckets => {
  const out: Buckets = { notTurnedIn: [], awaitingStatus: [], dueThisWeek: [], later: [], graded: [] };
  const weekEnd = addDays(today, 7);
  for (const course of courses) {
    for (const a of course.assignments) {
      const c: ClassifiedAssignment = { ...a, status: classify(a, today), course: course.name };
      switch (c.status) {
        case 'not-turned-in': out.notTurnedIn.push(c); break;
        case 'awaiting-status':
        case 'unknown': out.awaitingStatus.push(c); break;
        case 'upcoming': (c.dueDate && c.dueDate <= weekEnd ? out.dueThisWeek : out.later).push(c); break;
        case 'graded': out.graded.push(c); break;
      }
    }
  }
  out.notTurnedIn.sort(byDueAsc);
  out.awaitingStatus.sort(byDueAsc);
  out.dueThisWeek.sort(byDueAsc);
  out.later.sort(byDueAsc);
  out.graded.sort(byDueDesc); // most recent first, undated last
  return out;
};
