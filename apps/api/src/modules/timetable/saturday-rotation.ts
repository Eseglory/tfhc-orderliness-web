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

export type SaturdayGender = 'MALE' | 'FEMALE' | null;

export function normalizeGender(value?: string | null): SaturdayGender {
  const v = (value || '').trim().toLowerCase();
  if (['male', 'm', 'man', 'brother'].includes(v)) return 'MALE';
  if (['female', 'f', 'woman', 'sister'].includes(v)) return 'FEMALE';
  return null;
}

/** Pick this week's Saturday roster: always exactly `minimumStaffing` people (capped by the pool),
 * split evenly between men and women (4 + 4 for 8). The monthly minimum never inflates the roster;
 * it only decides who goes first. Within each gender, members with the fewest Saturdays this month
 * are chosen first (input order, seeded by the generator, breaks ties fairly).
 * If a gender has too few known members, the gap is filled from members with no gender recorded,
 * then from the other gender, and reported in `genderShortfall`.
 */
export function planSaturdayRoster(params: {
  memberIds: string[];
  counts: Map<string, number>;
  remainingSaturdays: number;
  monthlyMinimum: number;
  minimumStaffing: number;
  genders?: Map<string, SaturdayGender>;
}) {
  const remaining = Math.max(1, params.remainingSaturdays);
  const uniqueIds = [...new Set(params.memberIds)];
  const count = (id: string) => params.counts.get(id) || 0;
  const deficit = (id: string) => Math.max(0, params.monthlyMinimum - count(id));
  const outstanding = uniqueIds.reduce((sum, id) => sum + deficit(id), 0);
  const required = Math.min(uniqueIds.length, Math.max(1, params.minimumStaffing));
  const byFewest = (ids: string[]) => [...ids].sort((a, b) => count(a) - count(b));
  const unreachable = uniqueIds.filter(id => deficit(id) > remaining);

  if (!params.genders) {
    return { members: byFewest(uniqueIds).slice(0, required), required, outstanding, unreachable, genderShortfall: null as null | { male: number; female: number } };
  }
  const gender = (id: string) => params.genders!.get(id) ?? null;
  const pools = {
    MALE: byFewest(uniqueIds.filter(id => gender(id) === 'MALE')),
    FEMALE: byFewest(uniqueIds.filter(id => gender(id) === 'FEMALE')),
    UNKNOWN: byFewest(uniqueIds.filter(id => gender(id) === null)),
  };
  const targetMale = Math.floor(required / 2);
  const target = { MALE: targetMale, FEMALE: required - targetMale };
  const chosen = new Set<string>();
  const shortfall = { male: 0, female: 0 };
  for (const g of ['MALE', 'FEMALE'] as const) {
    for (const id of pools[g].slice(0, target[g])) chosen.add(id);
    const missing = target[g] - Math.min(target[g], pools[g].length);
    if (g === 'MALE') shortfall.male = missing; else shortfall.female = missing;
  }
  // Fill any gap from members with no gender recorded, then from whoever remains, fewest-served first.
  const fillOrder = [...pools.UNKNOWN, ...byFewest([...pools.MALE, ...pools.FEMALE].filter(id => !chosen.has(id)))];
  for (const id of fillOrder) {
    if (chosen.size >= required) break;
    chosen.add(id);
  }
  const members = byFewest([...chosen]);
  return { members, required, outstanding, unreachable, genderShortfall: shortfall.male || shortfall.female ? shortfall : null };
}
