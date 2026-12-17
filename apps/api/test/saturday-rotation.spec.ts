import { planSaturdayRoster, saturdaysInMonth } from '../src/modules/timetable/saturday-rotation';

describe('Saturday rotation calendar and monthly guarantees', () => {
  it.each([[2026, 11, 4], [2026, 7, 5], [2028, 1, 4]])('counts Saturdays correctly in %i-%i', (year, month, count) => {
    const dates = saturdaysInMonth(new Date(Date.UTC(year, month, 1)));
    expect(dates).toHaveLength(count);
    expect(dates.every(date => date.getUTCDay() === 6 && date.getUTCMonth() === month)).toBe(true);
  });
  it('always schedules exactly 8 and rotates through everyone before anyone repeats', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `m${i}`);
    const counts = new Map<string, number>();
    for (let i = 0; i < 5; i++) {
      const plan = planSaturdayRoster({ memberIds: ids, counts, remainingSaturdays: 5 - i, monthlyMinimum: 2, minimumStaffing: 8 });
      expect(plan.members).toHaveLength(8);
      expect(plan.required).toBe(8);
      expect(new Set(plan.members).size).toBe(8);
      for (const id of plan.members) expect(counts.get(id) || 0).toBe(0);
      for (const id of plan.members) counts.set(id, 1);
    }
    expect(ids.every(id => counts.get(id) === 1)).toBe(true);
  });
  it('prefers members with the fewest Saturdays and reports unreachable targets without growing the roster', () => {
    const plan = planSaturdayRoster({ memberIds: ['covered', 'missing', 'almost'], counts: new Map([['covered', 2], ['almost', 1]]), remainingSaturdays: 1, monthlyMinimum: 2, minimumStaffing: 2 });
    expect(plan.members).toEqual(['missing', 'almost']);
    expect(plan.unreachable).toEqual(['missing']);
  });
  it('picks 4 men and 4 women, fewest-served first, and rotates both sides', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `m${i}`);
    const genders = new Map(ids.map((id, i) => [id, i % 2 ? 'MALE' : 'FEMALE'] as [string, 'MALE' | 'FEMALE']));
    const counts = new Map<string, number>();
    for (let i = 0; i < 5; i++) {
      const plan = planSaturdayRoster({ memberIds: ids, counts, remainingSaturdays: 5 - i, monthlyMinimum: 2, minimumStaffing: 8, genders });
      expect(plan.members).toHaveLength(8);
      expect(plan.members.filter(id => genders.get(id) === 'MALE')).toHaveLength(4);
      expect(plan.members.filter(id => genders.get(id) === 'FEMALE')).toHaveLength(4);
      expect(plan.genderShortfall).toBeNull();
      for (const id of plan.members) { expect(counts.get(id) || 0).toBe(0); counts.set(id, 1); }
    }
  });
  it('fills a short gender from members with no gender recorded and reports it', () => {
    const ids = Array.from({ length: 14 }, (_, i) => `m${i}`);
    const genders = new Map<string, 'MALE' | 'FEMALE' | null>(ids.map((id, i) => [id, i < 2 ? 'MALE' : i < 8 ? 'FEMALE' : null]));
    const plan = planSaturdayRoster({ memberIds: ids, counts: new Map(), remainingSaturdays: 4, monthlyMinimum: 2, minimumStaffing: 8, genders });
    expect(plan.members).toHaveLength(8);
    expect(plan.members.filter(id => genders.get(id) === 'MALE')).toHaveLength(2);
    expect(plan.members.filter(id => genders.get(id) === 'FEMALE')).toHaveLength(4);
    expect(plan.genderShortfall).toEqual({ male: 2, female: 0 });
  });
});
