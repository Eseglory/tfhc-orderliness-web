import { PrismaClient, TimetableVersionStatus } from '@prisma/client';
import { TimetableReviewService } from '../src/modules/timetable/timetable-review.service';
import { AuditService } from '../src/common/rbac/audit.service';

// Real PostgreSQL transactions; external notification delivery is disabled.
describe('Timetable edits on isolated Docker PostgreSQL', () => {
  const url = process.env.DATABASE_URL || '';
  if (!/^postgresql:\/\/[^@]+@127\.0\.0\.1:55498\/tfhc_e2e$/.test(url)) throw new Error('Requires isolated Docker test database');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const notifications = { notifyReviewers: jest.fn().mockResolvedValue(undefined) };
  const service = new TimetableReviewService(db as any, new AuditService(db as any), notifications as any);
  const suffix = Date.now();
  let admin: any;
  let members: any[];
  const periods: string[] = [];
  beforeAll(async () => {
    admin = await db.user.create({ data: { email: `edit-${suffix}@example.test`, passwordHash: 'test-only', role: 'ADMIN' } });
    members = await Promise.all([1, 2, 3].map(i => db.member.create({ data: { memberCode: `EDIT-${suffix}-${i}`, firstName: `Test${i}`, lastName: 'Editor', phoneNumber: '08000000000', status: 'ACTIVE' } })));
  });
  afterAll(async () => {
    await db.timetablePeriod.deleteMany({ where: { id: { in: periods } } });
    await db.auditLog.deleteMany({ where: { actorUserId: admin.id } });
    await db.member.deleteMany({ where: { id: { in: members.map(m => m.id) } } });
    await db.user.delete({ where: { id: admin.id } });
    await db.$disconnect();
  });
  it.each(['PENDING_REVIEW', 'PUBLISHED'] as TimetableVersionStatus[])('persists replacement and swap in %s without losing duties or publication', async status => {
    const period = await db.timetablePeriod.create({ data: { weekStart: new Date('2026-12-07'), label: 'Isolated editing test', status: status as any } });
    periods.push(period.id);
    const publishedAt = status === 'PUBLISHED' ? new Date() : null;
    const version = await db.timetableVersion.create({ data: { periodId: period.id, status, publishedAt } });
    const sessions = await Promise.all([1, 2].map(i => db.timetableServiceSession.create({ data: { versionId: version.id, serviceDay: 'TUESDAY', sessionKey: `TEST_${i}`, serviceName: `Test service ${i}`, serviceDate: new Date('2026-12-08'), startTime: new Date('2026-12-08T18:00:00Z') } })));
    const first = await db.timetableAssignment.create({ data: { sessionId: sessions[0].id, memberId: members[0].id, role: 'LEAD_USHER', position: 'Door' } });
    const second = await db.timetableAssignment.create({ data: { sessionId: sessions[1].id, memberId: members[1].id, position: 'Aisle' } });
    await db.timetableReview.create({ data: { versionId: version.id, reviewerUserId: admin.id, decision: 'APPROVED' } });
    const replacement = await service.adjustAssignment({ sessionId: sessions[0].id, existingMemberId: members[0].id, newMemberId: members[2].id, reason: 'Local test replacement', actorUserId: admin.id });
    expect(await db.timetableAssignment.findUnique({ where: { id: replacement.id } })).toMatchObject({ memberId: members[2].id, role: 'LEAD_USHER', position: 'Door' });
    await service.swapAssignments({ assignmentId1: replacement.id, assignmentId2: second.id, actorUserId: admin.id });
    expect(await db.timetableAssignment.findUnique({ where: { id: replacement.id } })).toMatchObject({ memberId: members[1].id, role: 'LEAD_USHER', position: 'Door' });
    expect(await db.timetableAssignment.findUnique({ where: { id: second.id } })).toMatchObject({ memberId: members[2].id, position: 'Aisle' });
    expect(await db.timetableVersion.findUnique({ where: { id: version.id } })).toMatchObject({ status, publishedAt });
    expect(await db.timetablePeriod.findUnique({ where: { id: period.id } })).toMatchObject({ status });
    expect(await db.timetableReview.count({ where: { versionId: version.id } })).toBe(status === 'PUBLISHED' ? 1 : 0);
    expect(await db.auditLog.count({ where: { actorUserId: admin.id, action: 'TIMETABLE_ASSIGNMENT_SWAP', entityId: version.id } })).toBe(1);
    // Same-service swaps exercise the unique(sessionId, memberId) constraint.
    const third = await db.timetableAssignment.create({ data: { sessionId: sessions[0].id, memberId: members[0].id, position: 'Rear' } });
    await service.swapAssignments({ assignmentId1: replacement.id, assignmentId2: third.id, actorUserId: admin.id });
    expect(await db.timetableAssignment.count({ where: { sessionId: sessions[0].id } })).toBe(2);
    expect(await db.timetableAssignment.findUnique({ where: { id: replacement.id } })).toMatchObject({ memberId: members[0].id, position: 'Door' });
  });
});

