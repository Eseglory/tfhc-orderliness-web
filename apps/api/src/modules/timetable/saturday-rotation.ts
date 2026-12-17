/** Calendar dates are UTC dates representing the local service day (WAT). */
export function saturdaysInMonth(date: Date): Date[] {
  const result: Date[] = [];
  const cursor = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  while (cursor.getUTCMonth() === date.getUTCMonth()) {
    if (cursor.getUTCDay() === 6) result.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return result;
}

/** Pick this week's Saturday roster: always exactly `minimumStaffing` people (capped by the pool).
 * The monthly minimum no longer inflates the roster; it only decides who goes first. Members with the
 * fewest Saturdays this month are chosen first (input order, seeded by the generator, breaks ties
 * fairly), so the team rotates through everyone before anyone repeats.
 * Counts are distinct Saturdays in other current timetable versions, including drafts.
 */
export function planSaturdayRoster(params: {
  memberIds: string[];
  counts: Map<string, number>;
  remainingSaturdays: number;
  monthlyMinimum: number;
  minimumStaffing: number;
}) {
  const remaining = Math.max(1, params.remainingSaturdays);
  const uniqueIds = [...new Set(params.memberIds)];
  const deficit = (id: string) => Math.max(0, params.monthlyMinimum - (params.counts.get(id) || 0));
  const outstanding = uniqueIds.reduce((sum, id) => sum + deficit(id), 0);
  const required = Math.min(uniqueIds.length, Math.max(1, params.minimumStaffing));
  const members = [...uniqueIds].sort((a, b) => (params.counts.get(a) || 0) - (params.counts.get(b) || 0)).slice(0, required);
  // Members who can no longer reach the monthly target; reported as a warning, not used to grow the roster.
  const unreachable = uniqueIds.filter(id => deficit(id) > remaining);
  return { members, required, outstanding, unreachable };
}
