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

/** Size this week's roster so every member can still meet the monthly minimum.
 * Counts are distinct Saturdays in other current timetable versions, including drafts.
 * The input order is seeded by the generator to break equal-count ties fairly.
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
  // A member can serve only once per Saturday. Do not add covered members just
  // to fill slots that an already-missed monthly target can no longer use.
  const reachableOutstanding = uniqueIds.reduce((sum, id) => sum + Math.min(deficit(id), remaining), 0);
  const mandatory = uniqueIds.filter(id => deficit(id) >= remaining).length;
  const required = Math.min(uniqueIds.length, Math.max(params.minimumStaffing, mandatory, Math.ceil(reachableOutstanding / remaining)));
  const members = [...uniqueIds].sort((a, b) => (params.counts.get(a) || 0) - (params.counts.get(b) || 0)).slice(0, required);
  const unreachable = uniqueIds.filter(id => deficit(id) > remaining);
  return { members, required, outstanding, unreachable };
}
