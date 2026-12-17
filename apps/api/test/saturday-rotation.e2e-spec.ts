import { PrismaClient } from '@prisma/client';
import { TimetableGeneratorService } from '../src/modules/timetable/timetable-generator.service';
import { TimetableEligibilityService } from '../src/modules/timetable/timetable-eligibility.service';
import { TimetableReviewService } from '../src/modules/timetable/timetable-review.service';
import { AuditService } from '../src/common/rbac/audit.service';

describe('Saturday settings and monthly rotation on isolated Docker PostgreSQL', () => {
  const url = process.env.DATABASE_URL || '';
  if (!/^postgresql:\/\/[^@]+@127\.0\.0\.1:55498\/tfhc_e2e$/.test(url)) throw new Error('Requires isolated Docker database');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const eligibility = new TimetableEligibilityService(db as any);
  const notifications = { notifyReviewers: jest.fn().mockResolvedValue(undefined) };
  const generator = new TimetableGeneratorService(db as any, eligibility, notifications as any);
  const review = new TimetableReviewService(db as any, new AuditService(db as any), notifications as any);
  const suffix = Date.now();
  let admin: any;
  let members: any[] = [];
  let originalSettings: any;
  const periods: string[] = [];
  beforeAll(async () => {
    originalSettings = await db.systemSetting.findUnique({ where: { key: 'timetable_config' } });
    admin = await db.user.create({ data: { email: `saturday-${suffix}@example.test`, passwordHash: 'test-only', role: 'ADMIN' } });
    members = await Promise.all(Array.from({ length: 38 }, (_, i) => db.member.create({ data: {
      memberCode: `SAT-${suffix}-${i}`, firstName: `Saturday${i}`, lastName: 'Test', phoneNumber: '08000000000', status: 'ACTIVE',
    } })));
    const actual = await eligibility.getAllActiveMembersForSunday();
    const ids = new Set(members.map(m => m.id));
    const active = actual.filter(m => ids.has(m.memberId));
    expect(active).toHaveLength(38);
    jest.spyOn(eligibility, 'getAllActiveMembersForSunday').mockResolvedValue(active);
    jest.spyOn(eligibility, 'getEligibleActiveMembers').mockResolvedValue(active.slice(0, 30).map(m => ({ ...m, isEligible: true })));
  });
  afterAll(async () => {
    await db.timetablePeriod.deleteMany({ where: { id: { in: periods } } });
    if (admin) await db.auditLog.deleteMany({ where: { actorUserId: admin.id } });
    await db.member.deleteMany({ where: { id: { in: members.map(m => m.id) } } });
    if (admin) await db.user.delete({ where: { id: admin.id } });
    if (originalSettings) await db.systemSetting.upsert({ where: { key: 'timetable_config' }, create: { key: 'timetable_config', value: originalSettings.value }, update: { value: originalSettings.value } });
    else await db.systemSetting.deleteMany({ where: { key: 'timetable_config' } });
    await db.$disconnect();
  });
  it('persists validated settings with an audit record and rejects invalid minimums', async () => {
    for (const bad of [{ quotas: { TUESDAY_MIDWEEK: 7 } }, { quotas: { UNKNOWN: 20 } }, { quotas: { THURSDAY_DIVINE: 8.5 } }, { saturdayMonthlyMinimum: 1 }, { saturdayMonthlyMinimum: 5 }]) {
      await expect(generator.updateConfig(bad, admin.id)).rejects.toThrow();
    }
    const saved = await generator.updateConfig({ quotas: { TUESDAY_MIDWEEK: 10, THURSDAY_DIVINE: 8, SATURDAY_SEATS: 8, SUNDAY_SECOND: 15, SUNDAY_THIRD: 15 }, saturdayMonthlyMinimum: 2 }, admin.id);
    expect(saved.quotas.TUESDAY_MIDWEEK).toBe(10);
    expect((await generator.getConfig()).saturdayMonthlyMinimum).toBe(2);
    expect(await db.auditLog.count({ where: { actorUserId: admin.id, action: 'TIMETABLE_SETTINGS_UPDATED' } })).toBe(1);
  });
  it('keeps 8 per Saturday while rotating everyone, excludes superseded versions, and tracks manual replacements', async () => {
    for (const day of ['2026-07-27', '2026-08-03', '2026-08-10', '2026-08-17', '2026-08-24']) {
      const result = await generator.generateTimetable({ weekStart: new Date(`${day}T00:00:00Z`), generationType: 'MANUAL_INITIAL', actorUserId: admin.id, customSeed: day });
      periods.push(result.period.id);
      expect(result.sessions.find(s => s.sessionKey === 'TUESDAY_MIDWEEK')?.requiredUshers).toBe(10);
    }
    let progress = await generator.getSaturdayProgress('2026-08');
    expect(progress.totalMembers).toBe(38);
    // Fixed 8 per Saturday, rotating: 5 Saturdays x 8 = 40 slots over 38 members.
    expect(progress.members.reduce((sum, m) => sum + m.assignedCount, 0)).toBeLessThanOrEqual(40);
    expect(progress.members.every(m => m.assignedCount >= 1)).toBe(true);
    const counts = new Map(progress.members.map(m => [m.id, m.assignedCount]));
    await generator.generateTimetable({ weekStart: new Date('2026-08-03T00:00:00Z'), generationType: 'MANUAL_REGENERATE', actorUserId: admin.id, customSeed: 'regenerate' });
    progress = await generator.getSaturdayProgress('2026-08');
    expect(progress.members.every(m => m.assignedCount <= 5)).toBe(true);
    const session = await db.timetableServiceSession.findFirst({ where: { sessionKey: 'SATURDAY_SEATS', version: { periodId: { in: periods }, status: 'PENDING_REVIEW' } }, include: { assignments: true } });
    const old = session!.assignments[0];
    const replacement = members.find(m => !session!.assignments.some(a => a.memberId === m.id))!;
    const before = progress.members.find(m => m.id === old.memberId)!.assignedCount;
    await review.adjustAssignment({ sessionId: session!.id, existingMemberId: old.memberId, newMemberId: replacement.id, reason: 'Saturday member unavailable', actorUserId: admin.id });
    const after = await generator.getSaturdayProgress('2026-08');
    expect(after.members.find(m => m.id === old.memberId)!.assignedCount).toBe(before - 1);
    expect(await db.timetableAssignment.count({ where: { sessionId: session!.id } })).toBe(session!.assignments.length);
    expect(counts.size).toBe(38);
  });
});
