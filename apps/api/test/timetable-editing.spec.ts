import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { TimetableReviewService } from '../src/modules/timetable/timetable-review.service';

describe('Timetable member editing', () => {
  function setup(status = 'PUBLISHED') {
    const version = { id: 'v1', periodId: 'p1', status, period: { label: 'This week' } };
    const first = { id: 'a1', sessionId: 's1', memberId: 'm1', role: 'LEAD_USHER', position: 'Door' };
    const second = { id: 'a2', sessionId: 's2', memberId: 'm2', role: 'USHER', position: 'Aisle' };
    const session = { id: 's1', serviceDay: 'WEDNESDAY', versionId: 'v1', version, assignments: [first] };
    const tx = {
      timetableAssignment: { delete: jest.fn().mockResolvedValue(first), create: jest.fn().mockImplementation(async ({ data }) => data),
        update: jest.fn().mockImplementation(async ({ data }) => data), findFirst: jest.fn().mockResolvedValue(null) },
      timetableVersion: { findUnique: jest.fn().mockResolvedValue(version), update: jest.fn() },
      timetablePeriod: { update: jest.fn() },
      timetableReview: { findMany: jest.fn().mockResolvedValue([{ id: 'review' }]), deleteMany: jest.fn() },
    };
    const prisma = {
      timetableServiceSession: { findUnique: jest.fn().mockResolvedValue(session) },
      member: { findUnique: jest.fn().mockResolvedValue({ id: 'm3', status: 'ACTIVE' }) },
      timetableAssignment: { findUnique: jest.fn().mockImplementation(async ({ where }) => {
        const a = where.id === 'a1' ? first : second;
        return { ...a, member: { firstName: a.memberId, lastName: 'Member' }, session: { ...session, id: a.sessionId } };
      }) },
      $transaction: jest.fn(async callback => callback(tx)),
    };
    const audit = { recordWithin: jest.fn() };
    const notifications = { notifyReviewers: jest.fn().mockResolvedValue(undefined) };
    const service = new TimetableReviewService(prisma as any, audit as any, notifications as any);
    jest.spyOn(service, 'isAuthorizedReviewerOrAdmin').mockResolvedValue(true);
    return { service, prisma, tx, audit, notifications, session };
  }
  it.each([['timetable.manage', true], ['timetable.read', false]])('honors %s without granting edits to readers', async (permission, allowed) => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ role: 'MEMBER', email: 'editor@example.test',
      timetableReviewerDesignations: [], accessRoles: [{ role: { key: 'CUSTOM', permissions: [{ permission }] } }] }) } };
    const service = new TimetableReviewService(prisma as any, {} as any, {} as any);
    expect(await service.isAuthorizedReviewerOrAdmin('editor')).toBe(allowed);
  });
  const replace = { sessionId: 's1', existingMemberId: 'm1', newMemberId: 'm3', reason: 'Member unavailable', actorUserId: 'admin' };
  const swap = { assignmentId1: 'a1', assignmentId2: 'a2', actorUserId: 'admin' };

  it.each(['PENDING_REVIEW', 'APPROVED', 'PUBLISHED'])('replaces members in %s while preserving slot duties and auditing', async status => {
    const { service, tx, audit, notifications } = setup(status);
    const result = await service.adjustAssignment(replace);
    expect(result).toMatchObject({ memberId: 'm3', role: 'LEAD_USHER', position: 'Door', isManualAdjustment: true });
    expect(audit.recordWithin).toHaveBeenCalledWith(tx, expect.objectContaining({ action: 'TIMETABLE_MANUAL_ADJUSTMENT' }));
    if (status === 'PUBLISHED') {
      expect(tx.timetableVersion.update).not.toHaveBeenCalled();
      expect(tx.timetablePeriod.update).not.toHaveBeenCalled();
      expect(tx.timetableReview.deleteMany).not.toHaveBeenCalled();
      expect(notifications.notifyReviewers).not.toHaveBeenCalled();
    } else {
      expect(tx.timetableVersion.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING_REVIEW' }) }));
      expect(tx.timetableReview.deleteMany).toHaveBeenCalled();
      expect(notifications.notifyReviewers).toHaveBeenCalled();
    }
  });
  it.each(['PENDING_REVIEW', 'PUBLISHED'])('swaps members in %s without changing slot responsibilities', async status => {
    const { service, tx, audit, notifications } = setup(status);
    const result = await service.swapAssignments(swap);
    expect(result.assignment1).toMatchObject({ memberId: 'm2' });
    expect(result.assignment2).toMatchObject({ memberId: 'm1', role: 'USHER', position: 'Aisle' });
    expect(audit.recordWithin).toHaveBeenCalledWith(tx, expect.objectContaining({ action: 'TIMETABLE_ASSIGNMENT_SWAP' }));
    if (status === 'PUBLISHED') {
      expect(tx.timetableVersion.update).not.toHaveBeenCalled();
      expect(tx.timetablePeriod.update).not.toHaveBeenCalled();
      expect(notifications.notifyReviewers).not.toHaveBeenCalled();
    } else expect(tx.timetableReview.deleteMany).toHaveBeenCalled();
  });
  it('rejects duplicate and inactive replacements before writing', async () => {
    const { service, prisma } = setup();
    await expect(service.adjustAssignment({ ...replace, newMemberId: 'm1' })).rejects.toThrow(BadRequestException);
    prisma.member.findUnique.mockResolvedValueOnce({ id: 'm3', status: 'INACTIVE' });
    await expect(service.adjustAssignment(replace)).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('rejects self-swaps and collisions', async () => {
    const { service, tx } = setup();
    await expect(service.swapAssignments({ ...swap, assignmentId2: 'a1' })).rejects.toThrow(BadRequestException);
    tx.timetableAssignment.findFirst.mockResolvedValueOnce({ id: 'duplicate' } as never);
    await expect(service.swapAssignments(swap)).rejects.toThrow(BadRequestException);
    expect(tx.timetableAssignment.delete).not.toHaveBeenCalled();
  });
  it('requires editor authorization for both mutations', async () => {
    const { service, prisma } = setup();
    jest.spyOn(service, 'isAuthorizedReviewerOrAdmin').mockResolvedValue(false);
    await expect(service.adjustAssignment(replace)).rejects.toThrow(ForbiddenException);
    await expect(service.swapAssignments(swap)).rejects.toThrow(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
