import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TimetableService } from '../modules/timetable/timetable.service';
import { TimetableReviewService } from '../modules/timetable/timetable-review.service';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class WeeklyTimetableJob {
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

    if (['Sun', 'Mon'].includes(value('weekday') || '') && Number(value('hour')) >= 8 && Number(value('minute')) % 15 === 0) {
      const { currentWeekMonday, nextWeekMonday } = this.timetableService.getWatWeekStart(now);
      await this.remindPending(value('weekday') === 'Sun' ? nextWeekMonday : currentWeekMonday, value('weekday')!);
    }

    // Trigger automated generation every Saturday at 18:00 WAT (6:00 PM)
    if (value('weekday') === 'Sat' && value('hour') === '18' && value('minute') === '00') {
      try {
        const result = await this.timetableService.runScheduledSaturdayGeneration();
        if ((result as any)?.skipped) {
          this.logger.log(`Scheduled Saturday generation skipped: ${(result as any).reason}`);
          return;
        }

        this.logger.log('Successfully completed automated Saturday timetable generation');

      } catch (err: any) {
        this.logger.error(`Automated Saturday timetable generation failed: ${err.message}`, err.stack);
      }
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
          memberId, type: 'TIMETABLE_REVIEW_REQUEST', title: 'Reminder: review your ushering timetable',
          body: period.label + ' is awaiting your decision. Please approve or request changes.',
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
