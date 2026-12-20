import { WeeklyTimetableJob } from '../src/jobs/weekly-timetable.job';

function makeJob(runImpl: jest.Mock) {
  const service: any = {
    getWatWeekStart: () => ({
      currentWeekMonday: new Date('2026-12-14T00:00:00Z'),
      nextWeekMonday: new Date('2026-12-21T00:00:00Z'),
    }),
    runScheduledSaturdayGeneration: runImpl,
  };
  return new WeeklyTimetableJob(service, {} as any, {} as any);
}

describe('WeeklyTimetableJob catch-up generation', () => {
  afterEach(() => jest.useRealTimers());

  // 2026-12-20 is a Sunday; 07:00 UTC = 08:00 Lagos. Previously nothing ran off exactly Sat 18:00.
  it('generates next week on Sunday even though Saturday 18:00 was missed', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-20T06:30:00Z'));
    const run = jest.fn().mockResolvedValue({ period: {}, version: {} });
    await makeJob(run).process();
    expect(run).toHaveBeenCalledWith('NEXT');
  });

  it('does not run before Saturday 12:00 Lagos', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-19T10:00:00Z')); // Sat 11:00 Lagos
    const run = jest.fn();
    await makeJob(run).process();
    expect(run).not.toHaveBeenCalled();
  });

  it('retries after a failure, but not more often than every 10 minutes', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-19T17:05:00Z'));
    const run = jest.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ skipped: true });
    const job = makeJob(run);
    await job.process();
    jest.setSystemTime(new Date('2026-12-19T17:06:00Z'));
    await job.process();
    expect(run).toHaveBeenCalledTimes(1);
    jest.setSystemTime(new Date('2026-12-19T17:16:00Z'));
    await job.process();
    expect(run).toHaveBeenCalledTimes(2);
    jest.setSystemTime(new Date('2026-12-19T17:40:00Z'));
    await job.process();
    expect(run).toHaveBeenCalledTimes(2); // done for the week
  });

  it('catches up the current week early in the week', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-21T09:00:00Z')); // Monday
    const run = jest.fn().mockResolvedValue({ skipped: true });
    await makeJob(run).process();
    expect(run).toHaveBeenCalledWith('CURRENT');
  });
});

describe('default week shown to reviewers and members', () => {
  const prefers = (iso: string) => (require('../src/modules/timetable/timetable.service').TimetableService.prototype as any).prefersNextWeek.call({}, new Date(iso));
  it('switches to the new week from Sunday 12:00 Lagos', () => {
    expect(prefers('2026-12-20T10:59:00Z')).toBe(false); // Sun 11:59
    expect(prefers('2026-12-20T11:00:00Z')).toBe(true); // Sun 12:00
    expect(prefers('2026-12-20T22:59:00Z')).toBe(true); // Sun 23:59
    expect(prefers('2026-12-21T00:00:00Z')).toBe(false); // Mon 01:00, new week is now current
    expect(prefers('2026-12-19T20:00:00Z')).toBe(false); // Saturday
  });
});
