export type AssignmentStatus = 'not-turned-in' | 'awaiting-status' | 'upcoming' | 'graded' | 'unknown';

export interface Assignment {
  title: string;
  category: string;
  assignDate: string; // ISO yyyy-mm-dd
  dueDate: string; // ISO yyyy-mm-dd
  gradeValue: string; // raw Frontline value: '', '85', 'PRF', 'msg', ...
  maxValue: number | null;
}

export interface Course {
  name: string;
  section: string;
  teacher: string;
  currentGrade: number | null; // null when Frontline shows NG (no grades entered)
  assignments: Assignment[];
}

export interface Child {
  id: string; // Frontline local ID
  name: string; // nickname when present, e.g. "Alex"
  school: string;
  courses: Course[];
}

export interface Snapshot {
  scrapedAt: string; // ISO timestamp
  children: Child[];
}

export interface ClassifiedAssignment extends Assignment {
  status: AssignmentStatus;
  course: string;
}

export interface Buckets {
  notTurnedIn: ClassifiedAssignment[];
  awaitingStatus: ClassifiedAssignment[];
  dueThisWeek: ClassifiedAssignment[];
  later: ClassifiedAssignment[];
  graded: ClassifiedAssignment[];
}
