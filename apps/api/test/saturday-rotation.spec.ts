import { planSaturdayRoster, saturdaysInMonth } from '../src/modules/timetable/saturday-rotation';

describe('Saturday rotation calendar and monthly guarantees', () => {
  it.each([[2026, 11, 4], [2026, 7, 5], [2028, 1, 4]])('counts Saturdays correctly in %i-%i', (year, month, count) => {
    const dates = saturdaysInMonth(new Date(Date.UTC(year, month, 1)));
    expect(dates).toHaveLength(count);
    expect(dates.every(date => date.getUTCDay() === 6 && date.getUTCMonth() === month)).toBe(true);
  });
  it.each([2, 3, 4])('meets a monthly minimum of %i in four- and five-Saturday months', minimum => {
    for (const weeks of [4, 5]) {
      const ids = Array.from({ length: 38 }, (_, i) => `m${i}`);
      const counts = new Map<string, number>();
      for (let i = 0; i < weeks; i++) {
        const plan = planSaturdayRoster({ memberIds: ids, counts, remainingSaturdays: weeks - i, monthlyMinimum: minimum, minimumStaffing: 8 });
        expect(plan.unreachable).toEqual([]);
        expect(new Set(plan.members).size).toBe(plan.members.length);
        expect(plan.members.length).toBeGreaterThanOrEqual(8);
        for (const id of plan.members) counts.set(id, (counts.get(id) || 0) + 1);
      }
      expect(ids.every(id => (counts.get(id) || 0) >= minimum)).toBe(true);
    }
  });
  it('prioritizes deficits after a manual replacement and reports unreachable targets', () => {
    const plan = planSaturdayRoster({ memberIds: ['covered', 'missing', 'almost'], counts: new Map([['covered', 2], ['almost', 1]]), remainingSaturdays: 1, monthlyMinimum: 2, minimumStaffing: 1 });
    expect(plan.members).toEqual(['missing', 'almost']);
    expect(plan.unreachable).toEqual(['missing']);
  });
});
