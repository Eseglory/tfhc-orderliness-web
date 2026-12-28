import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TimetableService } from '../modules/timetable/timetable.service';
import { TimetableReviewService } from '../modules/timetable/timetable-review.service';
import { PrismaService } from '../prisma/prisma.service';

const RETRY_MS = 10 * 60 * 1000;

@Injectable()
export class WeeklyTimetableJob implements OnApplicationBootstrap {
  private readonly logger = new Logger(WeeklyTimetableJob.name);

  constructor(
    private readonly timetableService: TimetableService,
    private readonly reviewService: TimetableReviewService,
    private readonly prisma: PrismaService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { disabled: process.env.DISABLE_SCHEDULED_JOBS === 'true' })
  async process() {
    const now = new Date();
    const tz = process.env.TFHC_TIMEZONE || 'Africa/Lagos';
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const value = (type: string) => parts.find((x) => x.type === type)?.value;

    if (['Sun', 'Mon', 'Tue'].includes(value('weekday') || '') && Number(value('hour')) >= 8 && Number(value('minute')) % 15 === 0) {
      const { currentWeekMonday, nextWeekMonday } = this.timetableService.getWatWeekStart(now);
      // A reminder failure must never prevent the timetable from being generated below.
      try {
        // Sunday: once. Monday/Tuesday the week has started without approval, so remind every 4 hours.
        const day = value('weekday')!;
        const slot = day === 'Sun' ? day : day + Math.floor(Number(value('hour')) / 4);
        await this.remindPending(day === 'Sun' ? nextWeekMonday : currentWeekMonday, slot);
      } catch (err: any) {
        this.logger.error(`Review reminder failed: ${err.message}`, err.stack);
      }
    }

    // Generation is a level-triggered catch-up, not an exact-minute trigger: from Saturday 12:00 WAT (leaving a full day of retries before the Sunday 12:00 deadline)
    // onward the upcoming week must exist, and early in the week the current one must. A restart,
    // sleeping host or failed run is therefore retried instead of silently skipping the week.
    const weekday = value('weekday');
    const hour = Number(value('hour'));
    const target: 'NEXT' | 'CURRENT' | null =
      (weekday === 'Sat' && hour >= 12) || weekday === 'Sun' ? 'NEXT'
        : weekday === 'Mon' || weekday === 'Tue' ? 'CURRENT'
        : null;
    if (target) await this.ensureGenerated(target, now);
  }

  onApplicationBootstrap() {
    if (process.env.DISABLE_SCHEDULED_JOBS === 'true') return;
    void this.reviewService.applyAnyOneApprovalPolicyOnce().catch((e) => this.logger.error(`Approval policy update failed: ${e?.message}`));
    setTimeout(() => void this.process().catch((e) => this.logger.error(e?.message, e?.stack)), 30_000).unref?.();
  }

  private running = false;
  private lastAttempt = 0;
  private doneWeek: string | null = null;

  private async ensureGenerated(target: 'NEXT' | 'CURRENT', now: Date) {
    const { currentWeekMonday, nextWeekMonday } = this.timetableService.getWatWeekStart(now);
    const weekKey = (target === 'NEXT' ? nextWeekMonday : currentWeekMonday).toISOString();
    if (this.running || this.doneWeek === weekKey || now.getTime() - this.lastAttempt < RETRY_MS) return;
    this.running = true;
    this.lastAttempt = now.getTime();
    try {
      const result = await this.timetableService.runScheduledSaturdayGeneration(target);
      this.doneWeek = weekKey;
      if ((result as any)?.skipped) this.logger.log(`Scheduled generation skipped: ${(result as any).reason}`);
      else this.logger.log(`Automated timetable generation completed for ${weekKey}`);
    } catch (err: any) {
      this.logger.error(`Automated timetable generation for ${weekKey} failed, will retry in 10 min: ${err.message}`, err.stack);
      // Never fail silently: tell the reviewers why the week is missing.
      await this.alertGenerationFailed(weekKey.slice(0, 10), String(err.message)).catch((e) => this.logger.error(`Failure alert could not be sent: ${e.message}`));
    } finally {
      this.running = false;
    }
  }

  /** One in-app alert per reviewer, per week, per day, while generation keeps failing. */
  async alertGenerationFailed(week: string, reason: string) {
    const today = new Date().toISOString().slice(0, 10);
    for (const reviewer of await this.reviewService.getReviewers()) {
      const memberId = reviewer.user.member?.id;
      if (!memberId) continue;
      const key = ['generation-failed', week, today, reviewer.userId].join(':');
      const claim = await this.prisma.systemSetting.createMany({ data: [{ key, value: 'sent' }], skipDuplicates: true });
      if (!claim.count) continue;
      await this.prisma.memberNotification.create({ data: {
        memberId, type: 'TIMETABLE_REVIEW_REQUEST', title: 'Timetable was NOT generated',
        body: `The timetable for the week of ${week} could not be generated: ${reason}`.slice(0, 500),
        data: { url: '/admin/timetable' },
      } });
    }
  }

  async remindPending(weekStart: Date, day: string) {
    const period = await this.prisma.timetablePeriod.findFirst({
      where: { weekStart, periodType: 'REGULAR_WEEKLY', status: 'PENDING_REVIEW' },
      include: { versions: { where: { status: 'PENDING_REVIEW' }, include: { reviews: true } } },
    });
    const version = period?.versions.find(v => v.versionNumber === period.currentVersion);
    if (!period || !version) return;
    const week = weekStart.toISOString().slice(0, 10);
    for (const reviewer of await this.reviewService.getReviewers()) {
      const memberId = reviewer.user.member?.id;
      if (!memberId || version.reviews.some(r => r.reviewerUserId === reviewer.userId)) continue;
      await this.prisma.$transaction(async tx => {
        const key = ['review-reminder', version.id, day, reviewer.userId].join(':');
        const claim = await tx.systemSetting.createMany({ data: [{ key, value: 'sent' }], skipDuplicates: true });
        if (!claim.count) return;
        const user = await tx.user.findFirst({ where: { id: reviewer.userId, isActive: true } });
        if (!user) return;
        await tx.memberNotification.create({ data: {
          memberId, type: 'TIMETABLE_REVIEW_REQUEST', title: 'Reminder: timetable still needs approval',
          body: 'Members cannot see ' + period.label + ' until one reviewer approves it. Please approve or request changes now.',
          data: { versionId: version.id, url: '/admin/timetable?week=' + week },
        } });
      });
    }
  }

  /**
   * Directly triggers automated Saturday timetable generation for testing or administrative dispatch.
   */
  async handleSaturdayGeneration() {
    return this.timetableService.runScheduledSaturdayGeneration();
  }
}
