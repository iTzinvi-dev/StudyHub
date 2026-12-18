/** Local calendar date as YYYY-MM-DD. Focus and habit days share this clock. */
export function localDateStr(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDays(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(year, (month || 1) - 1, day || 1);
  date.setDate(date.getDate() + days);
  return localDateStr(date);
}

/** Whole calendar days from earlier to later. Negative when later is first. */
export function daysBetween(earlier: string, later: string): number {
  const [y1, m1, d1] = earlier.split('-').map(Number);
  const [y2, m2, d2] = later.split('-').map(Number);
  const start = Date.UTC(y1, (m1 || 1) - 1, d1 || 1);
  const end = Date.UTC(y2, (m2 || 1) - 1, d2 || 1);
  return Math.round((end - start) / 86_400_000);
}

/** Dates strictly between last and today. Today itself is still open. */
export function missedDates(last: string, today: string): string[] {
  const gap = daysBetween(last, today);
  const missed: string[] = [];
  for (let i = 1; i < gap; i++) missed.push(addDays(last, i));
  return missed;
}

export function streakIsBroken(
  lastStreakDate: string | undefined,
  today: string,
  frozenDates: string[]
): boolean {
  if (!lastStreakDate) return false;
  if (lastStreakDate === today) return false;
  if (daysBetween(lastStreakDate, today) <= 1) return false;
  const frozen = new Set(frozenDates);
  return missedDates(lastStreakDate, today).some((date) => !frozen.has(date));
}

export function streakAfterGoal(input: {
  currentStreak: number;
  lastStreakDate?: string;
  today: string;
  frozenDates: string[];
}): { streak: number; lastStreakDate: string; targetMet: boolean } {
  const current = input.currentStreak || 0;
  const last = input.lastStreakDate;
  if (last === input.today) {
    return { streak: current, lastStreakDate: input.today, targetMet: false };
  }
  if (!last || streakIsBroken(last, input.today, input.frozenDates)) {
    return { streak: 1, lastStreakDate: input.today, targetMet: true };
  }
  return { streak: current + 1, lastStreakDate: input.today, targetMet: true };
}

/** One decimal hour, shared by the session record and the running total. */
export function hoursFromMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.round((minutes / 60) * 10) / 10;
}

export function nextFocusStats(input: {
  totalHours: number;
  streak: number;
  todayMinutes: number;
  lastFocusDate?: string;
  lastStreakDate?: string;
  frozenDays?: string[];
  sessionMinutes: number;
  today?: string;
}): {
  totalHours: number;
  streak: number;
  todayMinutes: number;
  lastFocusDate: string;
  lastStreakDate?: string;
  targetMet: boolean;
  hoursAdded: number;
} {
  const today = input.today ?? localDateStr();
  const hoursAdded = hoursFromMinutes(input.sessionMinutes);
  const totalHours = Math.round(((input.totalHours || 0) + hoursAdded) * 10) / 10;
  const sameDay = input.lastFocusDate === today;
  const todayMinutes = (sameDay ? input.todayMinutes || 0 : 0) + input.sessionMinutes;
  const alreadyCounted = input.lastStreakDate === today;
  if (todayMinutes >= 240 && !alreadyCounted) {
    const outcome = streakAfterGoal({
      currentStreak: input.streak || 0,
      lastStreakDate: input.lastStreakDate,
      today,
      frozenDates: input.frozenDays || []
    });
    return {
      totalHours,
      streak: outcome.streak,
      todayMinutes,
      lastFocusDate: today,
      lastStreakDate: outcome.lastStreakDate,
      targetMet: outcome.targetMet,
      hoursAdded
    };
  }
  return {
    totalHours,
    streak: input.streak || 0,
    todayMinutes,
    lastFocusDate: today,
    lastStreakDate: input.lastStreakDate,
    targetMet: false,
    hoursAdded
  };
}
