import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TimetableEligibilityService, MemberEligibilityResult } from './timetable-eligibility.service';
import { TimetableNotificationService } from './timetable-notification.service';
import {
  TimetablePeriod,
  TimetableVersion,
  TimetableServiceSession,
  TimetableGenerationType,
  TimetableVersionStatus,
  TimetablePeriodStatus,
  Prisma,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { normalizeGender, planSaturdayRoster, saturdaysInMonth } from './saturday-rotation';

export interface ServiceDefinition {
  sessionKey: string;
  serviceDay: string;
  serviceName: string;
  dayOfWeekOffset: number; // 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri, 5=Sat, 6=Sun
  startHour: number;
  startMinute: number;
  endHour: number;
  endMinute: number;
  defaultUshers: number;
  serviceScheduleId?: string;
}

export const MIN_WEEKLY_SERVICE_MEMBERS = 8;
/** Sunday rule: every member serves on Sunday; each of 2nd and 3rd service needs at least 15. */
export const MIN_SUNDAY_SERVICE_MEMBERS = 15;

export function minMembersForSession(sessionKey: string): number {
  return sessionKey === 'SUNDAY_SECOND' || sessionKey === 'SUNDAY_THIRD'
    ? MIN_SUNDAY_SERVICE_MEMBERS
    : MIN_WEEKLY_SERVICE_MEMBERS;
}

export const WEEKLY_SERVICES: ServiceDefinition[] = [
  {
    sessionKey: 'TUESDAY_MIDWEEK',
    serviceDay: 'TUESDAY',
    serviceName: 'Mid-Week Service',
    dayOfWeekOffset: 1, // Tuesday
    startHour: 18,
    startMinute: 45,
    endHour: 20,
    endMinute: 15,
    defaultUshers: MIN_WEEKLY_SERVICE_MEMBERS,
    serviceScheduleId: 'tuesday-midweek',
  },
  {
    sessionKey: 'THURSDAY_DIVINE',
    serviceDay: 'THURSDAY',
    serviceName: 'Divine Intervention Service',
    dayOfWeekOffset: 3, // Thursday
    startHour: 8,
    startMinute: 0,
    endHour: 10,
    endMinute: 0,
    defaultUshers: MIN_WEEKLY_SERVICE_MEMBERS,
    serviceScheduleId: 'thursday-divine',
  },
  {
    sessionKey: 'SATURDAY_SEATS',
    serviceDay: 'SATURDAY',
    serviceName: 'Seat Arrangement',
    dayOfWeekOffset: 5, // Saturday
    startHour: 17,
    startMinute: 0,
    endHour: 18,
    endMinute: 0,
    defaultUshers: MIN_WEEKLY_SERVICE_MEMBERS,
    serviceScheduleId: 'saturday-seat-arrangement',
  },
  {
    sessionKey: 'SUNDAY_SECOND',
    serviceDay: 'SUNDAY',
    serviceName: 'Sunday Second Service',
    dayOfWeekOffset: 6, // Sunday
    startHour: 8,
    startMinute: 30,
    endHour: 10,
    endMinute: 0,
    defaultUshers: MIN_WEEKLY_SERVICE_MEMBERS,
    serviceScheduleId: 'sunday-second',
  },
  {
    sessionKey: 'SUNDAY_THIRD',
    serviceDay: 'SUNDAY',
    serviceName: 'Sunday Third Service',
    dayOfWeekOffset: 6, // Sunday
    startHour: 10,
    startMinute: 30,
    endHour: 12,
    endMinute: 0,
    defaultUshers: MIN_WEEKLY_SERVICE_MEMBERS,
    serviceScheduleId: 'sunday-third',
  },
];

export interface TimetableConfig {
  quotas: Record<string, number>;
  saturdayMonthlyMinimum: number;
  maxAssignmentsPerMemberPerWeek: number;
  lookbackWeeks: number;
  fairnessWeight: number; // 0.0 to 1.0
  consecutiveRestPreferred: boolean;
}

export const DEFAULT_TIMETABLE_CONFIG: TimetableConfig = {
  saturdayMonthlyMinimum: 2,
  quotas: {
    TUESDAY_MIDWEEK: MIN_WEEKLY_SERVICE_MEMBERS,
    THURSDAY_DIVINE: MIN_WEEKLY_SERVICE_MEMBERS,
    SATURDAY_SEATS: MIN_WEEKLY_SERVICE_MEMBERS,
    SUNDAY_SECOND: MIN_SUNDAY_SERVICE_MEMBERS,
    SUNDAY_THIRD: MIN_SUNDAY_SERVICE_MEMBERS,
  },
  maxAssignmentsPerMemberPerWeek: 2,
  lookbackWeeks: 6,
  fairnessWeight: 0.7,
  consecutiveRestPreferred: true,
};

/**
 * Deterministic Fisher-Yates shuffle using the seeded PRNG.
 */
function shuffleWithRng<T>(items: T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Seeded Mulberry32 pseudo-random number generator for deterministic repeatability and auditing.
 */
function createPrng(seedStr: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let s = h >>> 0;
  return function () {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

@Injectable()
export class TimetableGeneratorService {
  private readonly logger = new Logger(TimetableGeneratorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eligibilityService: TimetableEligibilityService,
    private readonly notifications: TimetableNotificationService,
  ) {}

  /**
   * Loads current system configuration or falls back to defaults,
   * enforcing the mandatory minimum of 8 members for every weekly service.
   */
  async getConfig(): Promise<TimetableConfig> {
    const normalizeQuotas = (raw?: Record<string, number>): Record<string, number> => {
      const merged: Record<string, number> = { ...DEFAULT_TIMETABLE_CONFIG.quotas, ...(raw || {}) };
      for (const service of WEEKLY_SERVICES) {
        const val = Number(merged[service.sessionKey]);
        const min = minMembersForSession(service.sessionKey);
        merged[service.sessionKey] = Math.max(min, Number.isFinite(val) && val > 0 ? Math.floor(val) : min);
      }
      return merged;
    };

    const setting = await this.prisma.systemSetting.findUnique({
      where: { key: 'timetable_config' },
    });
    if (!setting) {
      return {
        ...DEFAULT_TIMETABLE_CONFIG,
        quotas: normalizeQuotas(),
      };
    }
    try {
      const parsed = JSON.parse(setting.value);
      return {
        quotas: normalizeQuotas(parsed.quotas),
        saturdayMonthlyMinimum: Number.isInteger(parsed.saturdayMonthlyMinimum) ? Math.min(4, Math.max(2, parsed.saturdayMonthlyMinimum)) : 2,
        maxAssignmentsPerMemberPerWeek:
          parsed.maxAssignmentsPerMemberPerWeek || DEFAULT_TIMETABLE_CONFIG.maxAssignmentsPerMemberPerWeek,
        lookbackWeeks: parsed.lookbackWeeks || DEFAULT_TIMETABLE_CONFIG.lookbackWeeks,
        fairnessWeight: parsed.fairnessWeight ?? DEFAULT_TIMETABLE_CONFIG.fairnessWeight,
        consecutiveRestPreferred: parsed.consecutiveRestPreferred ?? DEFAULT_TIMETABLE_CONFIG.consecutiveRestPreferred,
      };
    } catch {
      return {
        ...DEFAULT_TIMETABLE_CONFIG,
        quotas: normalizeQuotas(),
      };
    }
  }

  async updateConfig(input: { quotas?: Record<string, number>; saturdayMonthlyMinimum?: number }, actorUserId: string) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['quotas', 'saturdayMonthlyMinimum'].includes(key))) {
      throw new BadRequestException('Provide service staffing numbers and/or the Saturday monthly minimum');
    }
    if (input.quotas !== undefined && (!input.quotas || typeof input.quotas !== 'object' || Array.isArray(input.quotas))) {
      throw new BadRequestException('Service staffing must be an object');
    }
    for (const [key, value] of Object.entries(input.quotas || {})) {
      if (!WEEKLY_SERVICES.some(service => service.sessionKey === key) ||
        !Number.isInteger(value) || value < minMembersForSession(key) || value > 500) {
        throw new BadRequestException(`Invalid staffing for ${key}. Use a whole number from ${minMembersForSession(key)} to 500.`);
      }
    }
    if (input.saturdayMonthlyMinimum !== undefined && (!Number.isInteger(input.saturdayMonthlyMinimum) ||
      input.saturdayMonthlyMinimum < 2 || input.saturdayMonthlyMinimum > 4)) {
      throw new BadRequestException('Saturday monthly minimum must be a whole number from 2 to 4');
    }
    const previous = await this.getConfig();
    const next = { ...previous, ...input, quotas: { ...previous.quotas, ...input.quotas } };
    await this.prisma.$transaction(async tx => {
      await tx.systemSetting.upsert({ where: { key: 'timetable_config' },
        create: { key: 'timetable_config', value: JSON.stringify(next) }, update: { value: JSON.stringify(next) } });
      await tx.auditLog.create({ data: { actorUserId, action: 'TIMETABLE_SETTINGS_UPDATED', entity: 'SystemSetting',
        entityId: 'timetable_config', previousData: previous as unknown as Prisma.InputJsonValue,
        newData: next as unknown as Prisma.InputJsonValue, reason: 'Updated timetable staffing and Saturday rotation settings' } });
    });
    return next;
  }

  private async getSaturdayMonthData(date: Date, excludeDate?: Date) {
    const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
    const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
    const sessions = await this.prisma.timetableServiceSession.findMany({
      where: { sessionKey: 'SATURDAY_SEATS', isSpecialEvent: false,
        serviceDate: { gte: start, lt: end },
        version: { status: { in: ['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'PUBLISHED'] }, period: { periodType: 'REGULAR_WEEKLY' } } },
      include: { assignments: { select: { memberId: true } }, version: { include: { period: true } } },
    });
    const memberDates = new Map<string, Set<string>>();
    const scheduledDates = new Set<string>();
    for (const session of sessions) {
      if (session.version.versionNumber !== session.version.period.currentVersion) continue;
      const key = session.serviceDate.toISOString().slice(0, 10);
      if (excludeDate && key === excludeDate.toISOString().slice(0, 10)) continue;
      scheduledDates.add(key);
      for (const assignment of session.assignments) {
        const dates = memberDates.get(assignment.memberId) || new Set<string>();
        dates.add(key); memberDates.set(assignment.memberId, dates);
      }
    }
    return { memberDates, counts: new Map([...memberDates].map(([id, dates]) => [id, dates.size])),
      scheduledDates, dates: saturdaysInMonth(date) };
  }

  async getSaturdayProgress(month?: string) {
    const selected = month || new Date(Date.now() + 3600000).toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(selected)) throw new BadRequestException('Month must use YYYY-MM');
    const date = new Date(`${selected}-01T00:00:00Z`);
    const [config, data, active] = await Promise.all([this.getConfig(), this.getSaturdayMonthData(date),
      this.eligibilityService.getAllActiveMembersForSunday()]);
    const members = active.map(member => ({ id: member.memberId, name: member.name, memberCode: member.memberCode,
      assignedCount: data.counts.get(member.memberId) || 0,
      remaining: Math.max(0, config.saturdayMonthlyMinimum - (data.counts.get(member.memberId) || 0)),
      dates: [...(data.memberDates.get(member.memberId) || [])].sort(),
    })).sort((a, b) => b.remaining - a.remaining || a.name.localeCompare(b.name));
    return { month: selected, monthlyMinimum: config.saturdayMonthlyMinimum,
      saturdayDates: data.dates.map(day => day.toISOString().slice(0, 10)),
      members, totalMembers: members.length, targetMet: members.filter(member => member.remaining === 0).length,
      remainingAssignments: members.reduce((sum, member) => sum + member.remaining, 0) };
  }

  /**
   * Selects `count` unique eligible active members for a given service using
   * fairness tiers (lowest weekly load first, avoiding unnecessary consecutive Tue/Thu
   * assignments and supervising minister overlap when alternatives exist).
   */
  private selectMembersForSession(params: {
    sessionKey: string;
    targetCount: number;
    alreadyAssigned: string[];
    eligibleMembers: MemberEligibilityResult[];
    currentWeekAssignments: Map<string, number>;
    pastCounts: Map<string, number>;
    monthlyCounts: Map<string, number>;
    assignedPerSession: Map<string, string[]>;
    supervisingMinisterId?: string;
    config: TimetableConfig;
    rng: () => number;
  }): string[] {
    const selected = [...params.alreadyAssigned];
    const selectedSet = new Set(selected);

    while (selected.length < params.targetCount) {
      const remaining = params.eligibleMembers.filter((m) => !selectedSet.has(m.memberId));
      if (remaining.length === 0) break;

      // Always prefer members with the fewest assignments so far this week.
      // Whenever the pool is large enough (e.g. >= 24), this naturally stays <= maxAssignmentsPerMemberPerWeek.
      let minWeekCount = Infinity;
      for (const m of remaining) {
        const c = params.currentWeekAssignments.get(m.memberId) || 0;
        if (c < minWeekCount) minWeekCount = c;
      }

      let pool = remaining.filter((m) => (params.currentWeekAssignments.get(m.memberId) || 0) === minWeekCount);

      // Spacing constraint: Avoid unnecessary consecutive Tuesday/Thursday assignments when alternatives exist
      if (
        params.config.consecutiveRestPreferred &&
        (params.sessionKey === 'TUESDAY_MIDWEEK' || params.sessionKey === 'THURSDAY_DIVINE')
      ) {
        const pairedKey = params.sessionKey === 'TUESDAY_MIDWEEK' ? 'THURSDAY_DIVINE' : 'TUESDAY_MIDWEEK';
        const pairedSet = new Set(params.assignedPerSession.get(pairedKey) || []);
        const nonPaired = pool.filter((m) => !pairedSet.has(m.memberId));
        if (nonPaired.length > 0) {
          pool = nonPaired;
        }
      }

      // Sunday double-duty avoidance when topping up
      if (params.sessionKey === 'SUNDAY_SECOND' || params.sessionKey === 'SUNDAY_THIRD') {
        const otherSunKey = params.sessionKey === 'SUNDAY_SECOND' ? 'SUNDAY_THIRD' : 'SUNDAY_SECOND';
        const otherSunSet = new Set(params.assignedPerSession.get(otherSunKey) || []);
        const nonOtherSun = pool.filter((m) => !otherSunSet.has(m.memberId));
        if (nonOtherSun.length > 0) {
          pool = nonOtherSun;
        }
      }

      // Supervising minister non-overlap preference when alternatives exist in this tier
      if (params.supervisingMinisterId) {
        const nonMinister = pool.filter((m) => m.memberId !== params.supervisingMinisterId);
        if (nonMinister.length > 0) {
          pool = nonMinister;
        }
      }

      const candidateWeights = pool.map((cand) => {
        const pastCount = params.pastCounts.get(cand.memberId) || 0;
        const fairnessMultiplier = 0.5 + params.config.fairnessWeight * 2;
        let weight = 100 / (1 + pastCount * fairnessMultiplier);

        // Monthly rotation constraint: prioritize candidates who need assignments to reach monthly target (>= 2)
        const candMonthlyCount = params.monthlyCounts.get(cand.memberId) || 0;
        if (candMonthlyCount === 0) {
          weight *= 2.5;
        } else if (candMonthlyCount === 1) {
          weight *= 1.5;
        }

        return { member: cand, weight: Math.max(weight, 0.01) };
      });

      const totalWeight = candidateWeights.reduce((sum, c) => sum + c.weight, 0);
      let roll = params.rng() * totalWeight;
      let picked = candidateWeights[0].member;
      for (const cw of candidateWeights) {
        roll -= cw.weight;
        if (roll <= 0) {
          picked = cw.member;
          break;
        }
      }

      selected.push(picked.memberId);
      selectedSet.add(picked.memberId);
      params.currentWeekAssignments.set(
        picked.memberId,
        (params.currentWeekAssignments.get(picked.memberId) || 0) + 1,
      );
    }

    return selected;
  }

  /**
   * Validates that a generated weekly schedule strictly satisfies all mandatory rules:
   * 1. All 5 weekly services are present.
   * 2. Every scheduled service has >= 8 unique active eligible members (and >= required quota).
   * 3. No inactive/ineligible members or duplicate assignments within any session.
   * 4. Every active eligible member is assigned to at least one Sunday service.
   * 5. Supervising minister & lead usher requirements are satisfied.
   */
  validateGeneratedSchedule(params: {
    excusedSundayIds?: Set<string>;
    eligibleMembers: MemberEligibilityResult[];
    assignedPerSession: Map<string, string[]>;
    requiredPerSession: Map<string, number>;
    assignedMinisters: Map<string, string>;
    hasMinisterCandidates: boolean;
  }): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    const eligibleIds = new Set(
      params.eligibleMembers
        .filter((m) => m.criteria?.isActiveAndNotSuspended)
        .map((m) => m.memberId),
    );

    if (eligibleIds.size < MIN_WEEKLY_SERVICE_MEMBERS) {
      errors.push(
        `Insufficient active eligible members: at least ${MIN_WEEKLY_SERVICE_MEMBERS} required per weekly service, but only ${eligibleIds.size} available.`,
      );
    }

    for (const service of WEEKLY_SERVICES) {
      const assigned = params.assignedPerSession.get(service.sessionKey) || [];
      const minForService = minMembersForSession(service.sessionKey);
      const required = Math.max(
        minForService,
        params.requiredPerSession.get(service.sessionKey) ?? service.defaultUshers,
      );

      const seen = new Set<string>();
      const validUnique: string[] = [];
      for (const memberId of assigned) {
        if (seen.has(memberId)) {
          errors.push(`${service.serviceName} (${service.sessionKey}) contains duplicate assignment for member ${memberId}.`);
          continue;
        }
        seen.add(memberId);
        if (!eligibleIds.has(memberId)) {
          errors.push(`${service.serviceName} (${service.sessionKey}) includes inactive or ineligible member ${memberId}.`);
          continue;
        }
        validUnique.push(memberId);
      }

      if (validUnique.length < minForService) {
        errors.push(
          `${service.serviceName} (${service.sessionKey}) has only ${validUnique.length} valid active member(s) assigned; minimum ${minForService} required.`,
        );
      } else if (validUnique.length < required) {
        errors.push(
          `${service.serviceName} (${service.sessionKey}) has only ${validUnique.length} valid active member(s) assigned; ${required} required.`,
        );
      }

      if (params.hasMinisterCandidates && !params.assignedMinisters.get(service.sessionKey)) {
        errors.push(`${service.serviceName} (${service.sessionKey}) is missing an assigned supervising minister.`);
      }
    }

    const sundayAssigned = new Set<string>([
      ...(params.assignedPerSession.get('SUNDAY_SECOND') || []),
      ...(params.assignedPerSession.get('SUNDAY_THIRD') || []),
    ]);

    // Members excused from Sunday are deliberately unscheduled, so they are not "missing".
    const missingFromSunday = Array.from(eligibleIds).filter((id) => !sundayAssigned.has(id) && !params.excusedSundayIds?.has(id));
    if (missingFromSunday.length > 0) {
      errors.push(
        `${missingFromSunday.length} active eligible member(s) were not assigned to any Sunday service.`,
      );
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Generates a timetable version for the specified weekStart date.
   */
  async generateTimetable(params: {
    weekStart: Date;
    generationType: TimetableGenerationType;
    actorUserId?: string;
    customSeed?: string;
    overrideConfig?: Partial<TimetableConfig>;
  }): Promise<{
    period: TimetablePeriod;
    version: TimetableVersion;
    sessions: TimetableServiceSession[];
    unfulfilledSlots: Array<{ sessionKey: string; missingCount: number; reason: string }>;
  }> {
    const baseConfig = await this.getConfig();
    const mergedQuotas: Record<string, number> = {
      ...baseConfig.quotas,
      ...(params.overrideConfig?.quotas || {}),
    };
    for (const service of WEEKLY_SERVICES) {
      const rawVal = Number(mergedQuotas[service.sessionKey]);
      const minForService = minMembersForSession(service.sessionKey);
      mergedQuotas[service.sessionKey] = Math.max(
        minForService,
        Number.isFinite(rawVal) && rawVal > 0 ? Math.floor(rawVal) : minForService,
      );
    }

    const config: TimetableConfig = {
      ...baseConfig,
      ...(params.overrideConfig || {}),
      quotas: mergedQuotas,
    };

    const seed = params.customSeed || randomBytes(16).toString('hex');
    const rng = createPrng(seed);

    // 1. Fetch and deduplicate active eligible members (preserving all 5 eligibility rules)
    const rawEligibleMembers = await this.eligibilityService.getEligibleActiveMembers();
    const seenEligibleIds = new Set<string>();
    const eligibleMembers: MemberEligibilityResult[] = [];
    for (const m of rawEligibleMembers) {
      if (!m || !m.memberId || !m.isEligible || !m.criteria?.isActiveAndNotSuspended) {
        continue;
      }
      if (seenEligibleIds.has(m.memberId)) {
        continue;
      }
      seenEligibleIds.add(m.memberId);
      eligibleMembers.push(m);
    }

    // Sunday uses EVERY active member, not only those who pass the app-engagement checks.
    const sundayPool: MemberEligibilityResult[] = [...eligibleMembers];
    const getSundayMembers = (this.eligibilityService as any).getAllActiveMembersForSunday;
    if (typeof getSundayMembers === 'function') {
      for (const m of (await getSundayMembers.call(this.eligibilityService)) as MemberEligibilityResult[]) {
        if (m?.memberId && m.criteria?.isActiveAndNotSuspended && !seenEligibleIds.has(m.memberId)) {
          seenEligibleIds.add(m.memberId);
          sundayPool.push(m);
        }
      }
    }

    // Members permanently kept off every timetable (e.g. very senior executives). Stored as a JSON list of member ids.
    const excludedSetting = await this.prisma.systemSetting.findUnique({ where: { key: 'timetable_excluded_members' } });
    let excludedIds = new Set<string>();
    try { excludedIds = new Set<string>(JSON.parse(excludedSetting?.value || '[]')); } catch { /* ignore malformed value */ }
    if (excludedIds.size) {
      for (const pool of [eligibleMembers, sundayPool]) {
        for (let i = pool.length - 1; i >= 0; i--) if (excludedIds.has(pool[i].memberId)) pool.splice(i, 1);
      }
    }

    // 2. Pre-flight staffing validation (fail BEFORE creating or modifying any DB records)
    if (eligibleMembers.length < MIN_WEEKLY_SERVICE_MEMBERS) {
      throw new BadRequestException(
        `Insufficient active eligible members to generate a valid weekly timetable: at least ${MIN_WEEKLY_SERVICE_MEMBERS} active eligible members are required per service, but only ${eligibleMembers.length} active eligible member(s) are available.`,
      );
    }

    if (config.quotas.SATURDAY_SEATS > sundayPool.length) {
      throw new BadRequestException(`Saturday seat arrangement requires ${config.quotas.SATURDAY_SEATS} members, but only ${sundayPool.length} active members are available.`);
    }

    const sundayRequired =
      (config.quotas['SUNDAY_SECOND'] ?? MIN_SUNDAY_SERVICE_MEMBERS) +
      (config.quotas['SUNDAY_THIRD'] ?? MIN_SUNDAY_SERVICE_MEMBERS);
    if (sundayPool.length < sundayRequired) {
      throw new BadRequestException(
        `Insufficient active members for Sunday: Second and Third service need at least ${MIN_SUNDAY_SERVICE_MEMBERS} each (${sundayRequired} total, every member serves once), but only ${sundayPool.length} active member(s) are available.`,
      );
    }

    for (const service of WEEKLY_SERVICES) {
      if (service.sessionKey === 'SUNDAY_SECOND' || service.sessionKey === 'SUNDAY_THIRD' || service.sessionKey === 'SATURDAY_SEATS') {
        continue; // Full active-pool staffing is checked against the full active pool above.
      }
      const reqCount = config.quotas[service.sessionKey] ?? MIN_WEEKLY_SERVICE_MEMBERS;
      if (reqCount > eligibleMembers.length) {
        throw new BadRequestException(
          `Insufficient active eligible members for ${service.serviceName}: requires ${reqCount} members, but only ${eligibleMembers.length} active eligible member(s) are available.`,
        );
      }
    }

    const weekMonday = new Date(
      Date.UTC(
        params.weekStart.getUTCFullYear(),
        params.weekStart.getUTCMonth(),
        params.weekStart.getUTCDate(),
      ),
    );
    // Members with an APPROVED excuse/permission covering a service day are not scheduled for that day.
    const excuseWindowEnd = new Date(weekMonday);
    excuseWindowEnd.setUTCDate(excuseWindowEnd.getUTCDate() + 7);
    const approvedExcuses = await this.prisma.absenceExcuse.findMany({
      where: {
        status: 'APPROVED',
        OR: [
          { startDate: { lt: excuseWindowEnd }, endDate: { gte: weekMonday } },
          { meeting: { startTime: { gte: weekMonday, lt: excuseWindowEnd } } },
        ],
      },
      select: { memberId: true, startDate: true, endDate: true, meeting: { select: { startTime: true } } },
    });
    const unavailableOn = (dayOffset: number): Set<string> => {
      const dayStart = new Date(weekMonday);
      dayStart.setUTCDate(dayStart.getUTCDate() + dayOffset);
      const dayEnd = new Date(dayStart);
      dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
      const ids = new Set<string>();
      for (const e of approvedExcuses) {
        const inRange = e.startDate && e.endDate && e.startDate < dayEnd && e.endDate >= dayStart;
        const meetingDay = e.meeting?.startTime && e.meeting.startTime >= dayStart && e.meeting.startTime < dayEnd;
        if (inRange || meetingDay) ids.add(e.memberId);
      }
      return ids;
    };
    const availableOn = <T extends { memberId: string }>(pool: T[], dayOffset: number): T[] => {
      const out = unavailableOn(dayOffset);
      return out.size ? pool.filter(m => !out.has(m.memberId)) : pool;
    };
    const sundayAvail = availableOn(sundayPool, 6);
    const saturdayAvail = availableOn(sundayPool, 5);

    const weekSunday = new Date(weekMonday);
    weekSunday.setUTCDate(weekSunday.getUTCDate() + 6);
    const label = `Week of ${weekMonday.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} – ${weekSunday.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`;

    // 3. Fetch lookback assignment history to calculate past load and Sunday service balance
    const lookbackStart = new Date(weekMonday);
    lookbackStart.setUTCDate(lookbackStart.getUTCDate() - config.lookbackWeeks * 7);

    const pastAssignments = await this.prisma.timetableAssignment.findMany({
      where: {
        session: {
          version: {
            status: { in: ['APPROVED', 'PUBLISHED'] },
          },
          serviceDate: {
            gte: lookbackStart,
            lt: weekMonday,
          },
        },
      },
      select: {
        memberId: true,
        session: {
          select: { serviceDate: true, sessionKey: true },
        },
      },
    });

    const pastCounts = new Map<string, number>();
    const pastSun2Counts = new Map<string, number>();
    const pastSun3Counts = new Map<string, number>();
    const lastAssignedDate = new Map<string, Date>();
    // Most recent Sunday service of each member: used to ALWAYS alternate Second <-> Third every Sunday.
    const lastSunday = new Map<string, { date: Date; key: string }>();

    for (const pa of pastAssignments) {
      if (pa.session.sessionKey === 'SUNDAY_SECOND' || pa.session.sessionKey === 'SUNDAY_THIRD') {
        const prev = lastSunday.get(pa.memberId);
        if (!prev || pa.session.serviceDate > prev.date) lastSunday.set(pa.memberId, { date: pa.session.serviceDate, key: pa.session.sessionKey });
      }
      pastCounts.set(pa.memberId, (pastCounts.get(pa.memberId) || 0) + 1);
      if (pa.session.sessionKey === 'SUNDAY_SECOND') {
        pastSun2Counts.set(pa.memberId, (pastSun2Counts.get(pa.memberId) || 0) + 1);
      } else if (pa.session.sessionKey === 'SUNDAY_THIRD') {
        pastSun3Counts.set(pa.memberId, (pastSun3Counts.get(pa.memberId) || 0) + 1);
      }
      const currLast = lastAssignedDate.get(pa.memberId);
      if (!currLast || pa.session.serviceDate > currLast) {
        lastAssignedDate.set(pa.memberId, pa.session.serviceDate);
      }
    }

    // Fetch current calendar month assignments to prioritize members reaching >= 2 target
    const monthStart = new Date(Date.UTC(weekMonday.getUTCFullYear(), weekMonday.getUTCMonth(), 1));
    const monthAssignments = await this.prisma.timetableAssignment.findMany({
      where: {
        session: {
          version: {
            status: { in: ['APPROVED', 'PUBLISHED'] },
          },
          serviceDate: {
            gte: monthStart,
            lt: weekMonday,
          },
        },
      },
      select: { memberId: true },
    });

    const monthlyCounts = new Map<string, number>();
    for (const ma of monthAssignments) {
      monthlyCounts.set(ma.memberId, (monthlyCounts.get(ma.memberId) || 0) + 1);
    }

    // 4. Select supervising ministers from Executive / Disciplinary pool
    const rawMinisterCandidates = await this.getSupervisingMinisterCandidates();
    const ministerCandidates = rawMinisterCandidates.filter((c: any) => (!c.status || c.status === 'ACTIVE') && !excludedIds.has(c.id));
    const assignedMinisters = new Map<string, string>();
    if (ministerCandidates.length > 0) {
      const shuffledMinisters = shuffleWithRng(ministerCandidates, rng);
      WEEKLY_SERVICES.forEach((service, idx) => {
        const minister = shuffledMinisters[idx % shuffledMinisters.length];
        assignedMinisters.set(service.sessionKey, minister.id);
      });
    }

    // Saturday follows the actual Saturday calendar month, including month-crossing weeks.
    const saturdayDate = new Date(weekMonday);
    saturdayDate.setUTCDate(saturdayDate.getUTCDate() + 5);
    const saturdayMonth = await this.getSaturdayMonthData(saturdayDate, saturdayDate);
    const genderRows = await this.prisma.member.findMany({ where: { id: { in: saturdayAvail.map(m => m.memberId) } }, select: { id: true, gender: true } });
    const saturdayGenders = new Map(genderRows.map(r => [r.id, normalizeGender(r.gender)]));
    const saturdayPlan = planSaturdayRoster({
      genders: saturdayGenders,
      memberIds: shuffleWithRng(saturdayAvail, rng).sort((a, b) => (pastCounts.get(a.memberId) || 0) - (pastCounts.get(b.memberId) || 0)).map(m => m.memberId),
      counts: saturdayMonth.counts,
      remainingSaturdays: saturdayMonth.dates.filter(date => date >= saturdayDate && !saturdayMonth.scheduledDates.has(date.toISOString().slice(0, 10))).length,
      monthlyMinimum: config.saturdayMonthlyMinimum,
      minimumStaffing: config.quotas.SATURDAY_SEATS,
    });

    // 5. Schedule Sunday FIRST so EVERY active eligible member is guaranteed a Sunday assignment
    //    and both SUNDAY_SECOND and SUNDAY_THIRD satisfy >= 8 (and their quotas).
    const currentWeekAssignments = new Map<string, number>();
    const assignedPerSession = new Map<string, string[]>();
    const requiredPerSession = new Map<string, number>();

    const reqSun2 = Math.max(MIN_SUNDAY_SERVICE_MEMBERS, config.quotas['SUNDAY_SECOND'] ?? MIN_SUNDAY_SERVICE_MEMBERS);
    const reqSun3 = Math.max(MIN_SUNDAY_SERVICE_MEMBERS, config.quotas['SUNDAY_THIRD'] ?? MIN_SUNDAY_SERVICE_MEMBERS);

    let targetSun2 = reqSun2;
    let targetSun3 = reqSun3;
    const totalEligible = sundayAvail.length;
    if (totalEligible > targetSun2 + targetSun3) {
      const extra = totalEligible - (targetSun2 + targetSun3);
      for (let i = 0; i < extra; i++) {
        if (targetSun2 <= targetSun3) {
          targetSun2++;
        } else {
          targetSun3++;
        }
      }
    }

    requiredPerSession.set('SUNDAY_SECOND', targetSun2);
    requiredPerSession.set('SUNDAY_THIRD', targetSun3);

    const sun2MinisterId = assignedMinisters.get('SUNDAY_SECOND');
    const sun3MinisterId = assignedMinisters.get('SUNDAY_THIRD');

    // Phase 5a: Partition all N active eligible members across SUNDAY_SECOND & SUNDAY_THIRD
    const cap1Sun2 =
      totalEligible >= targetSun2 + targetSun3
        ? targetSun2
        : Math.min(targetSun2, Math.ceil((totalEligible * targetSun2) / (targetSun2 + targetSun3)));
    const cap1Sun3 = totalEligible - cap1Sun2;

    const shuffledForSunday = shuffleWithRng(sundayAvail, rng).map((m) => {
      const p2 = pastSun2Counts.get(m.memberId) || 0;
      const p3 = pastSun3Counts.get(m.memberId) || 0;
      let affinity: number;
      if (m.memberId === sun2MinisterId && m.memberId !== sun3MinisterId) {
        affinity = -1000; // Supervising 2nd -> prefer ushering 3rd
      } else if (m.memberId === sun3MinisterId && m.memberId !== sun2MinisterId) {
        affinity = 1000; // Supervising 3rd -> prefer ushering 2nd
      } else {
        const last = lastSunday.get(m.memberId)?.key;
        // Strict alternation: served Second last Sunday -> Third now, and vice versa.
        affinity = last === 'SUNDAY_SECOND' ? -500 : last === 'SUNDAY_THIRD' ? 500 : (p3 - p2) + (rng() - 0.5) * 0.5;
      }
      return { member: m, affinity };
    });

    shuffledForSunday.sort((a, b) => Math.abs(b.affinity) - Math.abs(a.affinity));

    let sun2Members: string[] = [];
    let sun3Members: string[] = [];

    for (const item of shuffledForSunday) {
      const mId = item.member.memberId;
      if (item.affinity >= 0) {
        if (sun2Members.length < cap1Sun2) {
          sun2Members.push(mId);
        } else {
          sun3Members.push(mId);
        }
      } else {
        if (sun3Members.length < cap1Sun3) {
          sun3Members.push(mId);
        } else {
          sun2Members.push(mId);
        }
      }
      currentWeekAssignments.set(mId, (currentWeekAssignments.get(mId) || 0) + 1);
    }

    assignedPerSession.set('SUNDAY_SECOND', sun2Members);
    assignedPerSession.set('SUNDAY_THIRD', sun3Members);

    // Phase 5b: If N < targetSun2 + targetSun3 (e.g. 8 <= N < 16), top up each Sunday service to its target (>= 8)
    if (sun2Members.length < targetSun2) {
      sun2Members = this.selectMembersForSession({
        sessionKey: 'SUNDAY_SECOND',
        targetCount: targetSun2,
        alreadyAssigned: sun2Members,
        eligibleMembers: sundayAvail,
        currentWeekAssignments,
        pastCounts,
        monthlyCounts,
        assignedPerSession,
        supervisingMinisterId: sun2MinisterId,
        config,
        rng,
      });
      assignedPerSession.set('SUNDAY_SECOND', sun2Members);
    }

    if (sun3Members.length < targetSun3) {
      sun3Members = this.selectMembersForSession({
        sessionKey: 'SUNDAY_THIRD',
        targetCount: targetSun3,
        alreadyAssigned: sun3Members,
        eligibleMembers: sundayAvail,
        currentWeekAssignments,
        pastCounts,
        monthlyCounts,
        assignedPerSession,
        supervisingMinisterId: sun3MinisterId,
        config,
        rng,
      });
      assignedPerSession.set('SUNDAY_THIRD', sun3Members);
    }

    // Rotate Sunday Lead Usher (index 0) fairly via PRNG and avoid supervising minister overlap
    for (const sunKey of ['SUNDAY_SECOND', 'SUNDAY_THIRD'] as const) {
      const list = [...(assignedPerSession.get(sunKey) || [])];
      if (list.length > 1) {
        const minId = assignedMinisters.get(sunKey);
        const leadCandidates = list
          .map((id, idx) => ({ id, idx }))
          .filter((entry) => entry.id !== minId);
        const chosenPool = leadCandidates.length > 0 ? leadCandidates : list.map((id, idx) => ({ id, idx }));
        const pick = chosenPool[Math.floor(rng() * chosenPool.length)];
        if (pick.idx !== 0) {
          [list[0], list[pick.idx]] = [list[pick.idx], list[0]];
        }
        assignedPerSession.set(sunKey, list);
      }
    }

    // 6. Schedule Tuesday, Thursday, and Saturday services (each >= 8)
    for (const service of [...WEEKLY_SERVICES].sort((a, b) => a.sessionKey === 'SATURDAY_SEATS' ? -1 : b.sessionKey === 'SATURDAY_SEATS' ? 1 : 0)) {
      if (service.sessionKey === 'SUNDAY_SECOND' || service.sessionKey === 'SUNDAY_THIRD') {
        continue;
      }

      const required = service.sessionKey === 'SATURDAY_SEATS' ? saturdayPlan.required : Math.max(
        MIN_WEEKLY_SERVICE_MEMBERS,
        config.quotas[service.sessionKey] ?? service.defaultUshers,
      );
      requiredPerSession.set(service.sessionKey, required);

      const selected = service.sessionKey === 'SATURDAY_SEATS' ? saturdayPlan.members : this.selectMembersForSession({
        sessionKey: service.sessionKey,
        targetCount: required,
        alreadyAssigned: [],
        eligibleMembers: availableOn(eligibleMembers, service.dayOfWeekOffset),
        currentWeekAssignments,
        pastCounts,
        monthlyCounts,
        assignedPerSession,
        supervisingMinisterId: assignedMinisters.get(service.sessionKey),
        config,
        rng,
      });

      if (service.sessionKey === 'SATURDAY_SEATS') {
        for (const id of selected) currentWeekAssignments.set(id, (currentWeekAssignments.get(id) || 0) + 1);
      }

      // Ensure Lead Usher (index 0) is not the session's supervising minister when alternatives exist
      const sessionMinisterId = assignedMinisters.get(service.sessionKey);
      if (selected.length > 1 && sessionMinisterId && selected[0] === sessionMinisterId) {
        const swapIdx = selected.findIndex((id) => id !== sessionMinisterId);
        if (swapIdx > 0) {
          [selected[0], selected[swapIdx]] = [selected[swapIdx], selected[0]];
        }
      }

      assignedPerSession.set(service.sessionKey, selected);
    }

    // 6b. Lead usher / coordinator of every service must be from the Executive or Disciplinary Committee.
    const leadershipIds = new Set(ministerCandidates.map((c: any) => c.id as string));
    const poolIds = new Set(sundayPool.map(m => m.memberId));
    const leadWarnings: string[] = [];
    for (const service of WEEKLY_SERVICES) {
      const list = [...(assignedPerSession.get(service.sessionKey) || [])];
      if (list.length === 0) continue;
      const minister = assignedMinisters.get(service.sessionKey);
      const pickLead = () => list.find(id => leadershipIds.has(id) && id !== minister) ?? list.find(id => leadershipIds.has(id));
      let lead = pickLead();
      if (!lead) {
        const out = unavailableOn(service.dayOfWeekOffset);
        const candidate = [...leadershipIds]
          .filter(id => poolIds.has(id) && !out.has(id) && !list.includes(id) && id !== minister)
          .sort((a, b) => (currentWeekAssignments.get(a) || 0) - (currentWeekAssignments.get(b) || 0))[0];
        if (!candidate) {
          leadWarnings.push(`${service.serviceName}: no available Executive or Disciplinary Committee member to lead; review the lead usher.`);
          continue;
        }
        // Replace someone of the same gender on Saturday so the 4 men / 4 women balance holds.
        const sameGender = service.sessionKey === 'SATURDAY_SEATS'
          ? [...list].reverse().find(id => saturdayGenders.get(id) === saturdayGenders.get(candidate)) : undefined;
        const victim = sameGender ?? list[list.length - 1];
        list.splice(list.indexOf(victim), 1, candidate);
        currentWeekAssignments.set(victim, Math.max(0, (currentWeekAssignments.get(victim) || 1) - 1));
        currentWeekAssignments.set(candidate, (currentWeekAssignments.get(candidate) || 0) + 1);
        lead = candidate;
      }
      list.splice(list.indexOf(lead), 1);
      list.unshift(lead);
      assignedPerSession.set(service.sessionKey, list);
    }

    // 7. Strict Post-Generation Validation (MUST pass before persisting anything)
    const validation = this.validateGeneratedSchedule({
      eligibleMembers: sundayPool,
      excusedSundayIds: unavailableOn(6),
      assignedPerSession,
      requiredPerSession,
      assignedMinisters,
      hasMinisterCandidates: ministerCandidates.length > 0,
    });

    // The unattended weekly run must always leave something for reviewers to fix: a missing
    // timetable is worse than one with a flagged gap. Manual generation still refuses.
    if (!validation.valid && params.generationType === 'SCHEDULED_AUTO') {
      this.logger.warn(`Saving timetable with staffing problems: ${validation.errors.join(' ')}`);
      leadWarnings.push(...validation.errors.map((e) => `CHECK BEFORE APPROVING: ${e}`));
    } else if (!validation.valid) {
      throw new BadRequestException(
        `Generated timetable failed staffing validation: ${validation.errors.join(' ')}`,
      );
    }

    const unfulfilledSlots: Array<{ sessionKey: string; missingCount: number; reason: string }> = [];

    // Calculate fairness metrics
    const assignedMemberCounts = Array.from(currentWeekAssignments.values());
    const totalAssignedSlots = assignedMemberCounts.reduce((a, b) => a + b, 0);
    const totalRequiredSlots = WEEKLY_SERVICES.reduce(
      (sum, s) => sum + (requiredPerSession.get(s.sessionKey) ?? MIN_WEEKLY_SERVICE_MEMBERS),
      0,
    );

    const sundayAssignedSet = new Set<string>([
      ...(assignedPerSession.get('SUNDAY_SECOND') || []),
      ...(assignedPerSession.get('SUNDAY_THIRD') || []),
    ]);

    // Meeting the minimum of 8 takes priority over the weekly cap; tell reviewers when it was exceeded.
    const overCapCount = assignedMemberCounts.filter((c) => c > config.maxAssignmentsPerMemberPerWeek).length;
    const workloadWarnings =
      overCapCount > 0
        ? [
            `${overCapCount} member(s) exceed the limit of ${config.maxAssignmentsPerMemberPerWeek} assignments this week: only ${eligibleMembers.length} active eligible members are available to fill ${totalRequiredSlots} slots.`,
          ]
        : [];

    workloadWarnings.push(...leadWarnings);
    if (saturdayPlan.genderShortfall) workloadWarnings.push(
      `Saturday seat arrangement needs ${saturdayPlan.required / 2} men and ${saturdayPlan.required / 2} women, but the roster is short by ${saturdayPlan.genderShortfall.male} man/men and ${saturdayPlan.genderShortfall.female} woman/women. Members with no gender recorded were used to fill the gap; update member gender and review.`,
    );
    if (saturdayPlan.unreachable.length) workloadWarnings.push(
      `${saturdayPlan.unreachable.length} member(s) cannot reach ${config.saturdayMonthlyMinimum} Saturday assignments in the remaining dates this month. They are prioritized now; review the monthly Saturday progress.`,
    );
    const metadata: Prisma.InputJsonValue = {
      saturdayMonthlyMinimum: config.saturdayMonthlyMinimum,
      saturdayRequired: saturdayPlan.required,
      saturdayMonthlyShortfallMemberIds: saturdayPlan.unreachable,
      workloadWarnings,
      seed,
      generationType: params.generationType,
      configSnapshot: config as unknown as Prisma.InputJsonValue,
      eligibleCount: eligibleMembers.length,
      sundayCoverageCount: sundayAssignedSet.size,
      sundayPoolCount: sundayPool.length,
      sundayCoveragePercentage: sundayPool.length > 0 ? Math.round((sundayAssignedSet.size / sundayPool.length) * 1000) / 10 : 0,
      minimumMembersPerService: MIN_WEEKLY_SERVICE_MEMBERS,
      allServicesMeetMinimum: true,
      totalRequiredSlots,
      totalAssignedSlots,
      coveragePercentage: Math.round((totalAssignedSlots / totalRequiredSlots) * 1000) / 10,
      unfulfilledSlots: unfulfilledSlots as unknown as Prisma.InputJsonValue,
      generatedAt: new Date().toISOString(),
    };

    const summary: Prisma.InputJsonValue = {
      services: WEEKLY_SERVICES.map((s) => {
        const req = requiredPerSession.get(s.sessionKey) ?? MIN_WEEKLY_SERVICE_MEMBERS;
        const assigned = assignedPerSession.get(s.sessionKey)?.length || 0;
        return {
          sessionKey: s.sessionKey,
          serviceName: s.serviceName,
          required: req,
          assigned,
          isFullyStaffed: assigned >= req && assigned >= minMembersForSession(s.sessionKey),
        };
      }),
      uniqueMembersScheduled: currentWeekAssignments.size,
      sundayCoverageCount: sundayAssignedSet.size,
    };

    // 8. Persist TimetablePeriod, TimetableVersion, Sessions and Assignments atomically
    const result = await this.prisma.$transaction(async (tx) => {
      if (params.generationType === 'SCHEDULED_AUTO') {
        // pg_advisory_xact_lock only exists on PostgreSQL; SQLite already serializes writers.
        if (process.env.OPERATIONAL_DATABASE !== 'sqlite' && tx.$executeRaw) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${weekMonday.toISOString()}))`;
        }
        const existing = await tx.timetablePeriod.findFirst({ where: {
          weekStart: weekMonday, periodType: 'REGULAR_WEEKLY',
          versions: { some: { status: { in: ['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'PUBLISHED'] } } },
        } });
        if (existing) throw new BadRequestException('A timetable already exists for this week.');
      }
      let period = await tx.timetablePeriod.findFirst({
        where: { weekStart: weekMonday, periodType: 'REGULAR_WEEKLY' },
      });

      if (!period) {
        period = await tx.timetablePeriod.create({
          data: {
            weekStart: weekMonday,
            periodType: 'REGULAR_WEEKLY',
            label,
            status: TimetablePeriodStatus.DRAFT,
            currentVersion: 1,
          },
        });
      } else {
        period = await tx.timetablePeriod.update({
          where: { id: period.id },
          data: {
            currentVersion: { increment: 1 },
            status: TimetablePeriodStatus.DRAFT,
          },
        });
      }

      const versionNumber = period.currentVersion;

      // Mark any previous active versions for this period as SUPERSEDED
      await tx.timetableVersion.updateMany({
        where: { periodId: period.id, status: { notIn: ['SUPERSEDED', 'REJECTED'] } },
        data: { status: TimetableVersionStatus.SUPERSEDED },
      });

      const version = await tx.timetableVersion.create({
        data: {
          periodId: period.id,
          versionNumber,
          status: TimetableVersionStatus.PENDING_REVIEW,
          generationType: params.generationType,
          generatedByUserId: params.actorUserId || null,
          metadata,
          summary,
        },
      });

      const createdSessions: TimetableServiceSession[] = [];

      for (const service of WEEKLY_SERVICES) {
        const serviceDate = new Date(weekMonday);
        serviceDate.setUTCDate(serviceDate.getUTCDate() + service.dayOfWeekOffset);

        const startTime = new Date(serviceDate);
        startTime.setUTCHours(service.startHour - 1, service.startMinute, 0, 0); // Convert WAT (UTC+1) to UTC

        const endTime = new Date(serviceDate);
        endTime.setUTCHours(service.endHour - 1, service.endMinute, 0, 0);

        const required = requiredPerSession.get(service.sessionKey) ?? MIN_WEEKLY_SERVICE_MEMBERS;
        const memberIds = assignedPerSession.get(service.sessionKey) || [];
        const ministerId = assignedMinisters.get(service.sessionKey) || null;

        const session = await tx.timetableServiceSession.create({
          data: {
            versionId: version.id,
            serviceScheduleId: service.serviceScheduleId || null,
            serviceDay: service.serviceDay,
            serviceName: service.serviceName,
            sessionKey: service.sessionKey,
            serviceDate,
            startTime,
            endTime,
            requiredUshers: required,
            assignedUshersCount: memberIds.length,
            isFullyStaffed: memberIds.length >= required && memberIds.length >= MIN_WEEKLY_SERVICE_MEMBERS,
            supervisingMinisterId: ministerId,
            assignments: {
              create: memberIds.map((mId, index) => {
                const isLead = index === 0;
                const role = isLead ? 'LEAD_USHER' : 'USHER';
                let position = `Usher Section ${index + 1}`;
                if (isLead) {
                  if (service.sessionKey === 'TUESDAY_MIDWEEK' || service.sessionKey === 'THURSDAY_DIVINE') {
                    position = 'Lead Usher';
                  } else if (service.sessionKey.includes('SEAT')) {
                    position = 'Lead Floor Coordinator';
                  } else {
                    position = 'Main Sanctuary Lead';
                  }
                }
                return {
                  memberId: mId,
                  role,
                  position,
                };
              }),
            },
          },
        });

        createdSessions.push(session);
      }

      // Update period status to PENDING_REVIEW
      const updatedPeriod = await tx.timetablePeriod.update({
        where: { id: period.id },
        data: { status: TimetablePeriodStatus.PENDING_REVIEW },
      });

      return {
        period: updatedPeriod,
        version,
        sessions: createdSessions,
        unfulfilledSlots,
      };
    });

    this.notifications.notifyReviewers({
      versionId: result.version.id,
      weekLabel: result.period.label,
      isResubmission: false,
    }).catch((e) => this.logger.warn(`Failed to dispatch initial review notifications: ${e.message}`));

    return result;
  }

  /**
   * Retrieves active supervising minister candidates from Executive / Disciplinary pool.
   */
  async getSupervisingMinisterCandidates() {
    return this.prisma.member.findMany({
      where: {
        status: 'ACTIVE',
        OR: [
          { subTeam: { name: { in: ['Executive', 'Disciplinary Committee', 'Disciplinary Commitee'] } } },
          { roleInUnit: { in: ['Executive', 'Disciplinary Committee'] } },
        ],
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        preferredName: true,
        profilePhotoUrl: true,
        roleInUnit: true,
        subTeam: { select: { id: true, name: true } },
      },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
    });
  }

  /**
   * Generates a timetable for a Special Event or Programme.
   * Runs as a separate workflow that does not overwrite or interfere with regular weekly periods.
   */
  async generateSpecialEventTimetable(params: {
    title: string;
    eventDate: Date;
    startTime: Date;
    endTime?: Date;
    requiredUshers: number;
    supervisingMinisterId?: string;
    notes?: string;
    manualMemberIds?: string[];
    actorUserId: string;
  }): Promise<{
    period: TimetablePeriod;
    version: TimetableVersion;
    session: TimetableServiceSession;
  }> {
    if (!params.title?.trim()) {
      throw new BadRequestException('Special event title is required');
    }
    if (!params.requiredUshers || params.requiredUshers < 1) {
      throw new BadRequestException('At least 1 usher is required for the special event');
    }

    // 1. Get eligible active members
    const eligibleMembers = await this.eligibilityService.getEligibleActiveMembers();
    const eligibleMemberIds = new Set(eligibleMembers.map((m) => m.memberId));

    let selectedMemberIds: string[] = [];
    if (params.manualMemberIds && params.manualMemberIds.length > 0) {
      for (const mId of params.manualMemberIds) {
        if (!eligibleMemberIds.has(mId)) {
          throw new BadRequestException(`Member ${mId} does not qualify as an active eligible usher`);
        }
      }
      selectedMemberIds = Array.from(new Set(params.manualMemberIds));
    } else {
      // Fairly select from eligible active pool
      const eligibleList = [...eligibleMembers].sort(() => Math.random() - 0.5);
      selectedMemberIds = eligibleList.slice(0, params.requiredUshers).map((m) => m.memberId);
    }

    // 2. Resolve supervising minister
    let ministerId = params.supervisingMinisterId || null;
    if (!ministerId) {
      const candidates = await this.getSupervisingMinisterCandidates();
      if (candidates.length > 0) {
        ministerId = candidates[Math.floor(Math.random() * candidates.length)].id;
      }
    }

    const dateUtc = new Date(
      Date.UTC(
        params.eventDate.getUTCFullYear(),
        params.eventDate.getUTCMonth(),
        params.eventDate.getUTCDate(),
      ),
    );

    const label = `Special Event: ${params.title} (${dateUtc.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })})`;

    return this.prisma.$transaction(async (tx) => {
      const period = await tx.timetablePeriod.create({
        data: {
          weekStart: dateUtc,
          periodType: 'SPECIAL_EVENT',
          label,
          status: TimetablePeriodStatus.PENDING_REVIEW,
          currentVersion: 1,
        },
      });

      const version = await tx.timetableVersion.create({
        data: {
          periodId: period.id,
          versionNumber: 1,
          status: TimetableVersionStatus.PENDING_REVIEW,
          generationType: TimetableGenerationType.MANUAL_INITIAL,
          generatedByUserId: params.actorUserId,
          metadata: {
            isSpecialEvent: true,
            title: params.title,
            eventDate: dateUtc.toISOString(),
            requiredUshers: params.requiredUshers,
            assignedCount: selectedMemberIds.length,
          },
          summary: {
            isSpecialEvent: true,
            title: params.title,
            required: params.requiredUshers,
            assigned: selectedMemberIds.length,
          },
        },
      });

      const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
      const serviceDay = dayNames[dateUtc.getUTCDay()];

      const session = await tx.timetableServiceSession.create({
        data: {
          versionId: version.id,
          serviceDay,
          serviceName: params.title,
          sessionKey: `SPECIAL_${Date.now()}`,
          serviceDate: dateUtc,
          startTime: params.startTime,
          endTime: params.endTime || null,
          requiredUshers: params.requiredUshers,
          assignedUshersCount: selectedMemberIds.length,
          isFullyStaffed: selectedMemberIds.length >= params.requiredUshers,
          supervisingMinisterId: ministerId,
          isSpecialEvent: true,
          specialEventTitle: params.title,
          notes: params.notes || null,
          assignments: {
            create: selectedMemberIds.map((mId, index) => ({
              memberId: mId,
              role: index === 0 ? 'LEAD_USHER' : 'USHER',
              position: index === 0 ? 'Event Lead Usher' : `Usher Position ${index + 1}`,
            })),
          },
        },
      });

      return { period, version, session };
    });
  }
}
