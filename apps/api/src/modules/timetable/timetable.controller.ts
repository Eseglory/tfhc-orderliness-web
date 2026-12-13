import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PermissionsGuard } from '../../common/rbac/permissions.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../auth/jwt.strategy';
import { RequirePermissions } from '../../common/rbac/permissions.decorator';
import { TimetableService } from './timetable.service';
import { TimetableGeneratorService, DEFAULT_TIMETABLE_CONFIG } from './timetable-generator.service';
import { TimetableReviewService } from './timetable-review.service';
import { TimetableEligibilityService } from './timetable-eligibility.service';
import { TimetableAnalyticsService } from './timetable-analytics.service';
import { TimetableReviewDecision } from '@prisma/client';
import { ApiOperation } from '@nestjs/swagger';

// ---------------------------------------------------------------------------
// Member Timetable Controller
// ---------------------------------------------------------------------------
@Controller('me/timetable')
@UseGuards(JwtAuthGuard)
export class MemberTimetableController {
  constructor(private readonly timetableService: TimetableService) {}

  @Get('current')
  async getCurrent(@CurrentUser() user: AuthenticatedUser) {
    return this.timetableService.getMemberCurrentTimetable(user.memberId, user.userId);
  }
}

// ---------------------------------------------------------------------------
// Admin & Reviewer Timetable Controller
// ---------------------------------------------------------------------------
@Controller('timetable')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class TimetableAdminController {
  constructor(
    private readonly timetableService: TimetableService,
    private readonly generator: TimetableGeneratorService,
    private readonly reviewService: TimetableReviewService,
    private readonly eligibilityService: TimetableEligibilityService,
    private readonly analyticsService: TimetableAnalyticsService,
  ) {}

  @Get('admin/current')
  async getAdminCurrent(@CurrentUser() user: AuthenticatedUser, @Query('week') week?: string) {
    return this.timetableService.getAdminCurrentTimetable(user.userId, week);
  }

  @Get('admin/history')
  @RequirePermissions('timetable.read')
  async getHistory() {
    return this.timetableService.listHistory();
  }

  @Get('admin/version/:id')
  @RequirePermissions('timetable.read')
  async getVersion(@Param('id') id: string) {
    return this.timetableService.getVersionDetails(id);
  }

  @Post('admin/generate')
  @RequirePermissions('timetable.generate')
  async generate(
    @Body() body: { targetWeek?: 'CURRENT' | 'NEXT'; customSeed?: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.timetableService.catchUpOrGenerate(user.userId, body?.targetWeek || 'CURRENT');
  }

  @Post('admin/version/:id/review')
  async reviewVersion(
    @Param('id') id: string,
    @Body() body: { decision: TimetableReviewDecision; comments?: string; rejectionReason?: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.submitReview({
      versionId: id,
      reviewerUserId: user.userId,
      decision: body.decision,
      comments: body.comments,
      rejectionReason: body.rejectionReason,
    });
  }

  @Post('admin/version/:id/publish')
  @RequirePermissions('timetable.publish')
  async publishVersion(
    @Param('id') id: string,
    @Body() body: { force?: boolean } = {},
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const isSuperAdmin = user.isSuperAdmin || user.role === 'SUPER_ADMIN' || user.permissions?.includes('*') || user.role === 'ADMIN';
    return this.reviewService.publishTimetable(id, user.userId, isSuperAdmin && Boolean(body?.force));
  }

  @Post('admin/adjust')
  @ApiOperation({ summary: 'Replace an assigned member', description: 'Reviewers and administrators may replace an active member before or after publication. Preserves the slot role and position. Published corrections remain visible and audited; unpublished corrections reset approvals. Duplicate service assignments and loss of required Sunday coverage are rejected.' })
  async adjustAssignment(
    @Body() body: { sessionId: string; existingMemberId: string; newMemberId: string; reason: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.adjustAssignment({
      sessionId: body.sessionId,
      existingMemberId: body.existingMemberId,
      newMemberId: body.newMemberId,
      reason: body.reason,
      actorUserId: user.userId,
    });
  }

  @Post('admin/swap-assignments')
  @ApiOperation({ summary: 'Swap two assigned members', description: 'Exchanges two distinct members within one timetable version, retaining each slot role and position. Published timetables remain published; unpublished changes reset approvals. Requires reviewer or administrator authorization. Duplicate assignments and loss of required Sunday coverage are rejected.' })
  async swapAssignments(
    @Body() body: { assignmentId1: string; assignmentId2: string; reason?: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.swapAssignments({
      assignmentId1: body.assignmentId1,
      assignmentId2: body.assignmentId2,
      reason: body.reason,
      actorUserId: user.userId,
    });
  }

  @Patch('admin/assignment-position')
  async updateAssignmentPosition(
    @Body() body: { assignmentId: string; position?: string; role?: string; reason?: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.updateAssignmentPosition({
      assignmentId: body.assignmentId,
      position: body.position,
      role: body.role,
      reason: body.reason,
      actorUserId: user.userId,
    });
  }

  @Patch('admin/session-supervising-minister')
  async updateSessionSupervisingMinister(
    @Body() body: { sessionId: string; supervisingMinisterId: string; reason?: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.updateSessionSupervisingMinister({
      sessionId: body.sessionId,
      supervisingMinisterId: body.supervisingMinisterId,
      reason: body.reason,
      actorUserId: user.userId,
    });
  }

  @Post('admin/special-event')
  async generateSpecialEvent(
    @Body()
    body: {
      title: string;
      eventDate: string;
      startTime: string;
      endTime?: string;
      requiredUshers: number;
      supervisingMinisterId?: string;
      notes?: string;
      manualMemberIds?: string[];
    },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const isAuth = await this.reviewService.isAuthorizedForSpecialEvent(user.userId);
    if (!isAuth) {
      throw new ForbiddenException(
        'Only the three designated timetable reviewers and the Platform Owner may initiate special-event timetable generation.',
      );
    }
    return this.generator.generateSpecialEventTimetable({
      title: body.title,
      eventDate: new Date(body.eventDate),
      startTime: new Date(body.startTime),
      endTime: body.endTime ? new Date(body.endTime) : undefined,
      requiredUshers: Number(body.requiredUshers),
      supervisingMinisterId: body.supervisingMinisterId,
      notes: body.notes,
      manualMemberIds: body.manualMemberIds,
      actorUserId: user.userId,
    });
  }

  @Get('admin/supervising-ministers')
  @RequirePermissions('timetable.read')
  async getSupervisingMinisters() {
    return this.generator.getSupervisingMinisterCandidates();
  }

  @Get('admin/eligibility')
  @RequirePermissions('timetable.read')
  async getEligibility() {
    return this.eligibilityService.getEligibilityAudit();
  }

  @Get('admin/reviewers')
  @RequirePermissions('timetable.read')
  async getReviewers() {
    return this.reviewService.getReviewers();
  }

  @Get('admin/reviewers/official-status')
  @RequirePermissions('timetable.read')
  async getOfficialReviewersStatus() {
    return this.reviewService.getOfficialReviewersStatus();
  }

  @Post('admin/reviewers/sync-official')
  @RequirePermissions('timetable.manage')
  async syncOfficialReviewers(@CurrentUser() user: AuthenticatedUser) {
    return this.reviewService.syncOfficialReviewers(user.userId);
  }

  @Post('admin/reviewers')
  @RequirePermissions('timetable.manage')
  async setReviewers(
    @Body() body: { userIds: string[] },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.setReviewers(body.userIds, user.userId);
  }

  @Get('admin/policy')
  @RequirePermissions('timetable.read')
  async getPolicy() {
    return this.reviewService.getPolicy();
  }

  @Put('admin/policy')
  @RequirePermissions('timetable.manage')
  async updatePolicy(
    @Body() body: { requiredApprovalsCount?: number; autoPublishOnFullApproval?: boolean },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.updatePolicy(body, user.userId);
  }

  @Get('admin/chair-groups')
  @RequirePermissions('timetable.read')
  async getChairGroups(@Query('weekDate') weekDate?: string) {
    return this.timetableService.getSaturdayChairGroups(weekDate);
  }

  @Get('admin/settings')
  @RequirePermissions('timetable.read')
  @ApiOperation({ summary: 'Read timetable settings and default staffing', description: 'Default floors: Tuesday, Thursday and Saturday 8; Sunday services 15 each; Saturday assignments per active member per month 2. Saturday staffing automatically grows to meet the monthly target.' })
  async getSettings() {
    return { config: await this.generator.getConfig(), defaults: DEFAULT_TIMETABLE_CONFIG };
  }

  @Get('admin/assignment-members')
  @RequirePermissions('timetable.read')
  @ApiOperation({ summary: 'Active members available for manual timetable replacement', description: 'Returns id, name and memberCode for active members, including members without app engagement. The mutation still checks authorization, active status and duplicate assignments.' })
  async getAssignmentMembers() {
    return (await this.eligibilityService.getAllActiveMembersForSunday()).map(member => ({
      id: member.memberId, name: member.name, memberCode: member.memberCode,
    }));
  }

  @Patch('admin/settings')
  @RequirePermissions('timetable.manage')
  @ApiOperation({ summary: 'Update timetable staffing settings', description: 'Audited settings apply to subsequent generation only. Accepts quotas (known service keys, integer from default floor to 500) and saturdayMonthlyMinimum (integer 2–4). Does not rewrite published assignments. Requires timetable.manage.' })
  async updateSettings(@Body() body: { quotas?: Record<string, number>; saturdayMonthlyMinimum?: number }, @CurrentUser() user: AuthenticatedUser) {
    return this.generator.updateConfig(body, user.userId);
  }

  @Get('admin/saturday-progress')
  @RequirePermissions('timetable.read')
  @ApiOperation({ summary: 'Monthly Saturday assignment progress', description: 'Optional month YYYY-MM, defaults to the current WAT month. Counts distinct Saturdays per active member from current draft, pending, approved and published regular timetables. Superseded/rejected versions and special events do not count. These are scheduled assignments, not attendance.' })
  async getSaturdayProgress(@Query('month') month?: string) {
    return this.generator.getSaturdayProgress(month);
  }

  @Post('admin/chair-groups')
  @RequirePermissions('timetable.manage')
  async updateChairGroups(
    @Body() body: { groupA: string[]; groupB: string[] },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.timetableService.updateSaturdayChairGroups(body, user.userId);
  }

  @Get('admin/monthly-rotation')
  @RequirePermissions('timetable.read')
  async getMonthlyRotation(
    @Query('year') year?: number,
    @Query('month') month?: number,
  ) {
    return this.analyticsService.getMonthlyRotationAnalytics(
      year ? Number(year) : undefined,
      month ? Number(month) : undefined,
    );
  }

  @Post('admin/notify-reviewers')
  async notifyReviewers(
    @Body() body: { versionId: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reviewService.sendReviewNotifications(body.versionId, user.userId);
  }
}
