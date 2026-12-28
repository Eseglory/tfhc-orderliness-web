import { BadRequestException } from '@nestjs/common';
import {
  TimetableGenerationType,
  TimetablePeriodStatus,
  TimetableVersionStatus,
} from '@prisma/client';
import {
  TimetableGeneratorService,
  WEEKLY_SERVICES,
  MIN_WEEKLY_SERVICE_MEMBERS,
} from '../src/modules/timetable/timetable-generator.service';
import { MemberEligibilityResult } from '../src/modules/timetable/timetable-eligibility.service';

function makeEligibleMember(
  index: number,
  overrides: Partial<MemberEligibilityResult> = {},
): MemberEligibilityResult {
  const id = `member-${String(index).padStart(3, '0')}`;
  return {
    memberId: id,
    memberCode: `TFHC-${String(index).padStart(3, '0')}`,
    name: `Usher ${index}`,
    phoneNumber: `+234800000${String(index).padStart(4, '0')}`,
    email: `usher${index}@tfhc.test`,
    roleInUnit: index <= 2 ? 'Leader' : 'Member',
    subTeamName: index <= 2 ? 'Executive' : 'Main Sanctuary',
    isEligible: true,
    criteria: {
      existsInSystem: true,
      hasCompletedProfile: true,
      hasRegisteredCredentials: true,
      hasSignedInAtLeastOnce: true,
      hasAttemptedClockIn: true,
      isActiveAndNotSuspended: true,
    },
    exclusionReasons: [],
    lastLoginAt: new Date('2026-10-01T10:00:00Z'),
    totalAttendanceRecords: 3,
    totalClockInAttempts: 4,
    ...overrides,
  };
}

function createHarness(options: {
  eligibleMembers: MemberEligibilityResult[];
  ministers?: Array<{ id: string; firstName: string; lastName: string; status?: string; roleInUnit?: string }>;
  systemSettings?: Record<string, string>;
  pastApprovedAssignments?: Array<{ memberId: string; serviceDate: Date; sessionKey: string }>;
  extraActiveMembers?: MemberEligibilityResult[];
}) {
  const periods: any[] = [];
  const versions: any[] = [];
  const sessions: any[] = [];

  const systemSettings = options.systemSettings ?? {};
  const pastApproved = options.pastApprovedAssignments ?? [];
  const ministers = (options.ministers ?? []).map((m) => ({
    id: m.id,
    firstName: m.firstName,
    lastName: m.lastName,
    preferredName: null,
    profilePhotoUrl: null,
    roleInUnit: m.roleInUnit ?? 'Leader',
    status: m.status ?? 'ACTIVE',
    subTeam: { id: 'sub-exec', name: 'Executive' },
  }));

  const txMock: any = {
    timetablePeriod: {
      findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
        return periods.find(
          (p) =>
            p.weekStart.getTime() === where.weekStart.getTime() &&
            p.periodType === where.periodType,
        ) || null;
      }),
      create: jest.fn().mockImplementation(async ({ data }: any) => {
        const created = {
          id: `period-${periods.length + 1}`,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        periods.push(created);
        return created;
      }),
      update: jest.fn().mockImplementation(async ({ where, data }: any) => {
        const p = periods.find((item) => item.id === where.id);
        if (!p) throw new Error('Period not found');
        if (data.currentVersion?.increment) {
          p.currentVersion += data.currentVersion.increment;
        }
        if (data.status !== undefined) {
          p.status = data.status;
        }
        return p;
      }),
    },
    timetableVersion: {
      updateMany: jest.fn().mockImplementation(async ({ where, data }: any) => {
        let count = 0;
        for (const v of versions) {
          if (
            v.periodId === where.periodId &&
            !where.status.notIn.includes(v.status)
          ) {
            v.status = data.status;
            count++;
          }
        }
        return { count };
      }),
      create: jest.fn().mockImplementation(async ({ data }: any) => {
        const created = {
          id: `version-${versions.length + 1}`,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        versions.push(created);
        return created;
      }),
    },
    timetableServiceSession: {
      create: jest.fn().mockImplementation(async ({ data }: any) => {
        const createdSession = {
          id: `session-${sessions.length + 1}`,
          ...data,
          assignments: (data.assignments?.create || []).map((a: any, idx: number) => ({
            id: `assign-${sessions.length + 1}-${idx + 1}`,
            ...a,
          })),
        };
        sessions.push(createdSession);
        return createdSession;
      }),
    },
  };

  const prismaMock: any = {
    absenceExcuse: { findMany: jest.fn().mockImplementation(async () => (options as any).excuses ?? []) },
    systemSetting: {
      findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
        const val = systemSettings[where.key];
        return val !== undefined ? { key: where.key, value: val } : null;
      }),
    },
    timetableAssignment: {
      findMany: jest.fn().mockImplementation(async ({ where }: any) => {
        const gte: Date | undefined = where?.session?.serviceDate?.gte;
        const lt: Date | undefined = where?.session?.serviceDate?.lt;
        return pastApproved
          .filter((pa) => {
            if (gte && pa.serviceDate < gte) return false;
            if (lt && pa.serviceDate >= lt) return false;
            return true;
          })
          .map((pa) => ({
            memberId: pa.memberId,
            session: {
              serviceDate: pa.serviceDate,
              sessionKey: pa.sessionKey,
            },
          }));
      }),
    },
    member: {
      findMany: jest.fn().mockImplementation(async () => ministers),
    },
    timetableServiceSession: { findMany: jest.fn().mockImplementation(async ({ where }: any) => sessions
      .filter(s => s.sessionKey === where.sessionKey && s.serviceDate >= where.serviceDate.gte && s.serviceDate < where.serviceDate.lt)
      .map(s => { const version = versions.find(v => v.id === s.versionId); return { ...s,
        version: { ...version, period: periods.find(p => p.id === version.periodId) } }; })
      .filter(s => where.version.status.in.includes(s.version.status))) },
    timetablePeriod: txMock.timetablePeriod,
    $transaction: jest.fn().mockImplementation(async (cb: any) => cb(txMock)),
  };

  const eligibilityMock: any = {
    getEligibleActiveMembers: jest.fn().mockResolvedValue(options.eligibleMembers),
    getAllActiveMembersForSunday: jest
      .fn()
      .mockResolvedValue([...options.eligibleMembers, ...(options.extraActiveMembers ?? [])]),
  };

  const notificationsMock: any = {
    notifyReviewers: jest.fn().mockResolvedValue({ emailCount: 4, inAppCount: 4, recipients: [] }),
  };

  const service = new TimetableGeneratorService(prismaMock, eligibilityMock, notificationsMock);
  return {
    service,
    prismaMock,
    txMock,
    eligibilityMock,
    notificationsMock,
    periods,
    versions,
    sessions,
  };
}

describe('TimetableGeneratorService — Mandatory Sunday Coverage & Minimum 8 Staffing Rules', () => {
  const weekMonday = new Date('2026-12-07T00:00:00.000Z');

  it('still generates when a member has an approved excuse covering Sunday', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const excuses = [{ memberId: eligible[9].memberId, startDate: new Date('2026-12-01T00:00:00Z'), endDate: new Date('2027-01-30T00:00:00Z'), meeting: null }];
    const { service } = createHarness({ eligibleMembers: eligible, excuses } as any);
    const result = await service.generateTimetable({ weekStart: weekMonday, generationType: TimetableGenerationType.MANUAL_INITIAL, customSeed: 'excused' });
    for (const session of result.sessions as any[]) {
      expect(session.assignments.map((a: any) => a.memberId)).not.toContain(eligible[9].memberId);
    }
  });

  it('saves a scheduled timetable with warnings instead of discarding it', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const { service } = createHarness({ eligibleMembers: eligible });
    jest.spyOn(service, 'validateGeneratedSchedule').mockReturnValue({ valid: false, errors: ['some rule broke'] });
    const scheduled = await service.generateTimetable({ weekStart: weekMonday, generationType: TimetableGenerationType.SCHEDULED_AUTO, customSeed: 'w' });
    expect(scheduled.version.status).toBe(TimetableVersionStatus.PENDING_REVIEW);
    expect(JSON.stringify(scheduled.version.metadata)).toContain('some rule broke');
    await expect(service.generateTimetable({ weekStart: weekMonday, generationType: TimetableGenerationType.MANUAL_INITIAL })).rejects.toThrow('some rule broke');
  });

  it.each([30, 31, 36, 40, 45])(
    'assigns EVERY active member on Sunday and >= 8 unique active members to EVERY weekly service (pool size = %i)',
    async (memberCount) => {
      const eligible = Array.from({ length: memberCount }, (_, i) => makeEligibleMember(i + 1));
      const ministers = [
        { id: eligible[0].memberId, firstName: 'Lead', lastName: 'One', roleInUnit: 'Executive' },
        { id: eligible[1].memberId, firstName: 'Lead', lastName: 'Two', roleInUnit: 'Leader' },
      ];
      const { service, notificationsMock } = createHarness({
        eligibleMembers: eligible,
        ministers,
      });

      const result = await service.generateTimetable({
        weekStart: weekMonday,
        generationType: TimetableGenerationType.MANUAL_INITIAL,
        customSeed: `seed-${memberCount}`,
      });

      // 1. All 5 weekly services generated and pending reviewer approval
      expect(result.sessions).toHaveLength(WEEKLY_SERVICES.length);
      expect(result.version.status).toBe(TimetableVersionStatus.PENDING_REVIEW);
      expect(result.period.status).toBe(TimetablePeriodStatus.PENDING_REVIEW);
      expect(result.unfulfilledSlots).toEqual([]);
      expect(notificationsMock.notifyReviewers).toHaveBeenCalledTimes(1);

      const eligibleIdSet = new Set(eligible.map((m) => m.memberId));
      const sundayAssignedIds = new Set<string>();
      const weeklyCountByMember = new Map<string, number>();

      for (const session of result.sessions as any[]) {
        const assignedIds: string[] = session.assignments.map((a: any) => a.memberId);
        const uniqueIds = new Set(assignedIds);

        // No duplicate assignments within a service
        expect(uniqueIds.size).toBe(assignedIds.length);
        // At least 8 assigned members per service
        expect(uniqueIds.size).toBeGreaterThanOrEqual(
          session.serviceDay === 'SUNDAY' ? 15 : MIN_WEEKLY_SERVICE_MEMBERS,
        );
        expect(session.assignedUshersCount).toBe(uniqueIds.size);
        expect(session.isFullyStaffed).toBe(true);
        // Every assigned member is active & eligible
        for (const id of assignedIds) {
          expect(eligibleIdSet.has(id)).toBe(true);
          weeklyCountByMember.set(id, (weeklyCountByMember.get(id) || 0) + 1);
        }
        // Lead usher & supervising minister present
        expect(session.assignments[0].role).toBe('LEAD_USHER');
        expect(session.supervisingMinisterId).toBeTruthy();

        if (session.serviceDay === 'SUNDAY') {
          for (const id of assignedIds) {
            sundayAssignedIds.add(id);
          }
        }
      }

      // 2. Every active eligible member MUST appear in the Sunday schedule
      expect(sundayAssignedIds.size).toBe(eligible.length);
      for (const m of eligible) {
        expect(sundayAssignedIds.has(m.memberId)).toBe(true);
      }

      // 3. When N >= 24, max weekly assignments <= 2, zero Tue/Thu overlap, zero Sun2/Sun3 overlap
      if (memberCount >= 24) {
        for (const [, count] of weeklyCountByMember.entries()) {
          expect(count).toBeLessThanOrEqual(Math.ceil((result.version.metadata as any).totalRequiredSlots / memberCount));
        }
        const tueIds = new Set(
          (result.sessions.find((s: any) => s.sessionKey === 'TUESDAY_MIDWEEK') as any).assignments.map(
            (a: any) => a.memberId,
          ),
        );
        const thuIds = new Set(
          (result.sessions.find((s: any) => s.sessionKey === 'THURSDAY_DIVINE') as any).assignments.map(
            (a: any) => a.memberId,
          ),
        );
        const tueThuOverlap = [...tueIds].filter((id) => thuIds.has(id));
        expect(tueThuOverlap).toHaveLength(0);

        const sun2Ids = new Set(
          (result.sessions.find((s: any) => s.sessionKey === 'SUNDAY_SECOND') as any).assignments.map(
            (a: any) => a.memberId,
          ),
        );
        const sun3Ids = new Set(
          (result.sessions.find((s: any) => s.sessionKey === 'SUNDAY_THIRD') as any).assignments.map(
            (a: any) => a.memberId,
          ),
        );
        const sunOverlap = [...sun2Ids].filter((id) => sun3Ids.has(id));
        expect(sunOverlap).toHaveLength(0);
      }
    },
  );

  it.each([0, 1, 5, 7])(
    'rejects generation and does not write any DB records when active eligible members < 8 (pool size = %i)',
    async (memberCount) => {
      const eligible = Array.from({ length: memberCount }, (_, i) => makeEligibleMember(i + 1));
      const { service, prismaMock, txMock, notificationsMock } = createHarness({
        eligibleMembers: eligible,
      });

      await expect(
        service.generateTimetable({
          weekStart: weekMonday,
          generationType: TimetableGenerationType.MANUAL_INITIAL,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(txMock.timetablePeriod.create).not.toHaveBeenCalled();
      expect(txMock.timetableVersion.create).not.toHaveBeenCalled();
      expect(notificationsMock.notifyReviewers).not.toHaveBeenCalled();
    },
  );

  it('does not count inactive/ineligible or duplicate member entries toward the minimum of 8', async () => {
    const active7 = Array.from({ length: 7 }, (_, i) => makeEligibleMember(i + 1));
    const duplicate1 = makeEligibleMember(1); // Duplicate of member-001
    const inactiveMember = makeEligibleMember(99, {
      isEligible: false,
      criteria: {
        existsInSystem: true,
        hasCompletedProfile: true,
        hasRegisteredCredentials: true,
        hasSignedInAtLeastOnce: true,
        hasAttemptedClockIn: true,
        isActiveAndNotSuspended: false,
      },
    });

    const { service, prismaMock } = createHarness({
      eligibleMembers: [...active7, duplicate1, inactiveMember],
    });

    await expect(
      service.generateTimetable({
        weekStart: weekMonday,
        generationType: TimetableGenerationType.MANUAL_INITIAL,
      }),
    ).rejects.toThrow(/at least 8 active eligible members/i);

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('rejects custom service quota exceeding available active eligible members without mutating history', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const { service, prismaMock } = createHarness({
      eligibleMembers: eligible,
    });

    await expect(
      service.generateTimetable({
        weekStart: weekMonday,
        generationType: TimetableGenerationType.MANUAL_INITIAL,
        overrideConfig: {
          quotas: {
            TUESDAY_MIDWEEK: 40,
            THURSDAY_DIVINE: 8,
            SATURDAY_SEATS: 8,
            SUNDAY_SECOND: 8,
            SUNDAY_THIRD: 8,
          },
        },
      }),
    ).rejects.toThrow(/Mid-Week Service.*requires 40/i);

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('overrides legacy timetable_config quotas below 8 to enforce minimum 8 per service', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const { service } = createHarness({
      eligibleMembers: eligible,
      systemSettings: {
        timetable_config: JSON.stringify({
          quotas: {
            TUESDAY_MIDWEEK: 4,
            THURSDAY_DIVINE: 4,
            SATURDAY_SEATS: 6,
            SUNDAY_SECOND: 8,
            SUNDAY_THIRD: 8,
          },
        }),
      },
    });

    const config = await service.getConfig();
    for (const svc of WEEKLY_SERVICES) {
      expect(config.quotas[svc.sessionKey]).toBeGreaterThanOrEqual(8);
    }

    const result = await service.generateTimetable({
      weekStart: weekMonday,
      generationType: TimetableGenerationType.MANUAL_INITIAL,
      customSeed: 'legacy-config-seed',
    });

    for (const session of result.sessions as any[]) {
      expect(session.assignments.length).toBeGreaterThanOrEqual(8);
      expect(session.requiredUshers).toBeGreaterThanOrEqual(8);
    }
  });

  it('rotates fairly across multiple weeks without repeatedly excluding any active member', async () => {
    const eligible = Array.from({ length: 32 }, (_, i) => makeEligibleMember(i + 1));
    const ministers = [
      { id: eligible[0].memberId, firstName: 'Exec', lastName: 'One', roleInUnit: 'Executive' },
      { id: eligible[1].memberId, firstName: 'Exec', lastName: 'Two', roleInUnit: 'Leader' },
    ];
    const pastApprovedAssignments: Array<{ memberId: string; serviceDate: Date; sessionKey: string }> = [];
    const { service } = createHarness({
      eligibleMembers: eligible,
      ministers,
      pastApprovedAssignments,
    });

    const totalByMember = new Map<string, number>();
    const sun2ByMember = new Map<string, number>();
    const sun3ByMember = new Map<string, number>();

    for (let week = 0; week < 4; week++) {
      const monday = new Date(Date.UTC(2026, 11, 7 + week * 7));
      const res = await service.generateTimetable({
        weekStart: monday,
        generationType: TimetableGenerationType.SCHEDULED_AUTO,
        customSeed: `fair-week-${week}`,
      });

      const sundayCovered = new Set<string>();
      for (const s of res.sessions as any[]) {
        expect(s.assignments.length).toBeGreaterThanOrEqual(8);
        for (const a of s.assignments) {
          totalByMember.set(a.memberId, (totalByMember.get(a.memberId) || 0) + 1);
          if (s.sessionKey === 'SUNDAY_SECOND') {
            sun2ByMember.set(a.memberId, (sun2ByMember.get(a.memberId) || 0) + 1);
            sundayCovered.add(a.memberId);
          } else if (s.sessionKey === 'SUNDAY_THIRD') {
            sun3ByMember.set(a.memberId, (sun3ByMember.get(a.memberId) || 0) + 1);
            sundayCovered.add(a.memberId);
          }
          pastApprovedAssignments.push({
            memberId: a.memberId,
            serviceDate: s.serviceDate,
            sessionKey: s.sessionKey,
          });
        }
      }

      expect(sundayCovered.size).toBe(eligible.length);
    }

    const totals = eligible.map((m) => totalByMember.get(m.memberId) || 0);
    const minTotal = Math.min(...totals);
    const maxTotal = Math.max(...totals);
    // Over 4 weeks, every member serves at least 4 times (every Sunday) and workload spread stays tight
    expect(minTotal).toBeGreaterThanOrEqual(4);
    expect(maxTotal - minTotal).toBeLessThanOrEqual(3);
  });

  it('avoids assigning a session supervising minister as floor usher or lead usher in the same session when alternatives exist', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const ministers = [
      { id: eligible[0].memberId, firstName: 'Min', lastName: 'Alpha', roleInUnit: 'Executive' },
    ];
    const { service } = createHarness({
      eligibleMembers: eligible,
      ministers,
    });

    const result = await service.generateTimetable({
      weekStart: weekMonday,
      generationType: TimetableGenerationType.MANUAL_INITIAL,
      customSeed: 'minister-non-overlap',
    });

    for (const session of result.sessions as any[]) {
      expect(session.supervisingMinisterId).toBe(eligible[0].memberId);
      const assignedIds = session.assignments.map((a: any) => a.memberId);
      // Lead usher should never be the supervising minister when >= 8 other active members exist
      expect(assignedIds[0]).not.toBe(session.supervisingMinisterId);
    }

    // Wait: eligible[0] is still an active member and MUST be assigned to a Sunday service!
    const sun2 = result.sessions.find((s: any) => s.sessionKey === 'SUNDAY_SECOND') as any;
    const sun3 = result.sessions.find((s: any) => s.sessionKey === 'SUNDAY_THIRD') as any;
    const allSundayIds = new Set([
      ...sun2.assignments.map((a: any) => a.memberId),
      ...sun3.assignments.map((a: any) => a.memberId),
    ]);
    expect(allSundayIds.has(eligible[0].memberId)).toBe(true);
  });

  it('validateGeneratedSchedule detects duplicates, inactive members, < 8 staffing, and missing Sunday members', () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const { service } = createHarness({ eligibleMembers: eligible });

    const requiredPerSession = new Map<string, number>(
      WEEKLY_SERVICES.map((s) => [s.sessionKey, s.serviceDay === 'SUNDAY' ? 15 : 8]),
    );
    const assignedMinisters = new Map<string, string>();

    const validIds8 = eligible.slice(0, 8).map((m) => m.memberId);
    const sun2Ids = eligible.slice(0, 15).map((m) => m.memberId);
    const sun3Ids = eligible.slice(15, 30).map((m) => m.memberId);
    const assignedPerSession = new Map<string, string[]>([
      ['TUESDAY_MIDWEEK', [...validIds8]],
      ['THURSDAY_DIVINE', [...validIds8]],
      ['SATURDAY_SEATS', [...validIds8]],
      ['SUNDAY_SECOND', [...sun2Ids]],
      ['SUNDAY_THIRD', [...sun3Ids]],
    ]);

    expect(
      service.validateGeneratedSchedule({
        eligibleMembers: eligible,
        assignedPerSession,
        requiredPerSession,
        assignedMinisters,
        hasMinisterCandidates: false,
      }).valid,
    ).toBe(true);

    // 1. Duplicate within a session -> invalid & reduces unique count below 8
    const dupMap = new Map(assignedPerSession);
    dupMap.set('TUESDAY_MIDWEEK', [...validIds8.slice(0, 7), validIds8[0]]);
    const dupRes = service.validateGeneratedSchedule({
      eligibleMembers: eligible,
      assignedPerSession: dupMap,
      requiredPerSession,
      assignedMinisters,
      hasMinisterCandidates: false,
    });
    expect(dupRes.valid).toBe(false);
    expect(dupRes.errors.some((e) => e.includes('duplicate'))).toBe(true);

    // 2. Inactive member counted -> invalid
    const inactMap = new Map(assignedPerSession);
    inactMap.set('SATURDAY_SEATS', [...validIds8.slice(0, 7), 'inactive-member-id']);
    const inactRes = service.validateGeneratedSchedule({
      eligibleMembers: eligible,
      assignedPerSession: inactMap,
      requiredPerSession,
      assignedMinisters,
      hasMinisterCandidates: false,
    });
    expect(inactRes.valid).toBe(false);
    expect(inactRes.errors.some((e) => e.includes('inactive or ineligible'))).toBe(true);

    // 3. Active member omitted from Sunday -> invalid
    const omitSunMap = new Map(assignedPerSession);
    omitSunMap.set('SUNDAY_THIRD', sun3Ids.slice(0, 13)); // two members left out of Sunday and below 15!
    const omitSunRes = service.validateGeneratedSchedule({
      eligibleMembers: eligible,
      assignedPerSession: omitSunMap,
      requiredPerSession,
      assignedMinisters,
      hasMinisterCandidates: false,
    });
    expect(omitSunRes.valid).toBe(false);
    expect(omitSunRes.errors.some((e) => e.includes('not assigned to any Sunday service'))).toBe(true);
  });

  it('warns reviewers when a small pool forces members over the weekly limit', async () => {
    const run = async (count: number) => {
      const { service } = createHarness({
        eligibleMembers: Array.from({ length: count }, (_, i) => makeEligibleMember(i + 1)),
      });
      const res = await service.generateTimetable({
        weekStart: weekMonday,
        generationType: TimetableGenerationType.MANUAL_INITIAL,
        customSeed: `cap-${count}`,
      });
      return (res.version.metadata as any).workloadWarnings as string[];
    };

    expect(await run(30)).toEqual(expect.arrayContaining([expect.stringContaining('exceed the limit')]));
    await expect(run(29)).rejects.toThrow(/Sunday/);
  });

  it('puts every active member on Sunday, in two disjoint groups (one per service), even without app activity', async () => {
    const eligible = Array.from({ length: 29 }, (_, i) => makeEligibleMember(i + 1));
    const inactiveInApp = Array.from({ length: 9 }, (_, i) =>
      makeEligibleMember(100 + i, { isEligible: false, exclusionReasons: ['Has never signed into the application since launch'] }),
    );
    const { service } = createHarness({ eligibleMembers: eligible, extraActiveMembers: inactiveInApp });

    const res = await service.generateTimetable({
      weekStart: weekMonday,
      generationType: TimetableGenerationType.MANUAL_INITIAL,
      customSeed: 'sunday-all',
    });
    const ids = (key: string) =>
      (res.sessions.find((s: any) => s.sessionKey === key) as any).assignments.map((a: any) => a.memberId) as string[];
    const sun2 = ids('SUNDAY_SECOND');
    const sun3 = ids('SUNDAY_THIRD');

    expect(new Set([...sun2, ...sun3]).size).toBe(38);
    expect(sun2.filter((id) => sun3.includes(id))).toHaveLength(0);
    expect(Math.abs(sun2.length - sun3.length)).toBeLessThanOrEqual(1);
    // Weekday services still use only app-eligible members
    for (const key of ['TUESDAY_MIDWEEK', 'THURSDAY_DIVINE']) {
      expect(ids(key).every((id) => id.startsWith('member-0'))).toBe(true);
    }
  });

  it('swaps which group serves the 2nd vs 3rd service from week to week', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const past: Array<{ memberId: string; serviceDate: Date; sessionKey: string }> = [];
    const { service } = createHarness({ eligibleMembers: eligible, pastApprovedAssignments: past });
    const group2: string[][] = [];
    for (let week = 0; week < 3; week++) {
      const res = await service.generateTimetable({
        weekStart: new Date(Date.UTC(2026, 11, 7 + week * 7)),
        generationType: TimetableGenerationType.SCHEDULED_AUTO,
        customSeed: `rot-${week}`,
      });
      for (const s of res.sessions as any[]) {
        for (const a of s.assignments)
          past.push({ memberId: a.memberId, serviceDate: s.serviceDate, sessionKey: s.sessionKey });
      }
      group2.push((res.sessions.find((s: any) => s.sessionKey === 'SUNDAY_SECOND') as any).assignments.map((a: any) => a.memberId));
    }
    // Over 3 weeks no member is stuck on the 2nd service every single week
    const stuck = eligible.filter((m) => group2.every((g) => g.includes(m.memberId)));
    expect(stuck).toHaveLength(0);
  });
  it('schedules every active member on at least two Saturdays across a complete month, including inactive app users', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const extra = Array.from({ length: 8 }, (_, i) => makeEligibleMember(100 + i, { isEligible: false }));
    const { service, sessions } = createHarness({ eligibleMembers: eligible, extraActiveMembers: extra });
    for (const day of ['2026-07-27', '2026-08-03', '2026-08-10', '2026-08-17', '2026-08-24']) {
      await service.generateTimetable({ weekStart: new Date(`${day}T00:00:00Z`), generationType: TimetableGenerationType.MANUAL_INITIAL, customSeed: day });
    }
    const counts = new Map<string, number>();
    for (const session of sessions.filter((s: any) => s.sessionKey === 'SATURDAY_SEATS')) {
      for (const a of session.assignments) counts.set(a.memberId, (counts.get(a.memberId) || 0) + 1);
    }
    for (const member of [...eligible, ...extra]) expect(counts.get(member.memberId)).toBeGreaterThanOrEqual(2);
    expect(new Set(sessions.filter((s: any) => s.sessionKey === 'SATURDAY_SEATS').map((s: any) => s.serviceDate.getUTCMonth()))).toEqual(new Set([7]));
  });

  it('does not count superseded versions or the regenerated Saturday twice', async () => {
    const eligible = Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1));
    const { service } = createHarness({ eligibleMembers: eligible });
    const input = { weekStart: new Date('2026-08-03T00:00:00Z'), generationType: TimetableGenerationType.MANUAL_INITIAL, customSeed: 'stable' };
    const first = await service.generateTimetable(input);
    const second = await service.generateTimetable(input);
    expect(second.version.metadata).toMatchObject({ saturdayRequired: (first.version.metadata as any).saturdayRequired });
    const progress = await service.getSaturdayProgress('2026-08');
    expect(progress.members.every(member => member.assignedCount <= 1)).toBe(true);
  });

  it('reports an impossible late-month target instead of pretending all members met it', async () => {
    const { service } = createHarness({ eligibleMembers: Array.from({ length: 30 }, (_, i) => makeEligibleMember(i + 1)) });
    const result = await service.generateTimetable({ weekStart: new Date('2026-12-21T00:00:00Z'), generationType: TimetableGenerationType.MANUAL_INITIAL });
    expect((result.version.metadata as any).saturdayMonthlyShortfallMemberIds).toHaveLength(30);
    expect(result.sessions.find(s => s.sessionKey === 'SATURDAY_SEATS')?.requiredUshers).toBe(30);
  });

});
