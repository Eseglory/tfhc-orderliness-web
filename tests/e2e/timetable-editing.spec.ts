import { test, expect, Page } from '@playwright/test';

async function fixture(page: Page, status: string, reject = false, failRefresh = false, saturday = false, manager = '') {
  const user = { userId: manager || 'admin', email: 'editor@example.test', role: 'ADMIN', isSuperAdmin: !manager, permissions: manager ? ['attendance.read','attendance.manage','events.read','events.create','timetable.read','timetable.generate','timetable.publish','timetable.review','timetable.manage'] : ['*'], accessRoles: [], firstName: 'Editor' };
  const members = [
    { id: 'm1', firstName: 'Ada', lastName: 'First', memberCode: '001' },
    { id: 'm2', firstName: 'Bola', lastName: 'Second', memberCode: '002' },
    { id: 'm3', firstName: 'Chidi', lastName: 'Third', memberCode: '003' },
  ];
  const assignment = (member: typeof members[number], id: string) => ({ id, memberId: member.id, fullName: `${member.firstName} ${member.lastName}`, memberCode: member.memberCode, role: 'USHER', position: 'Door', assignedAt: '2026-12-10' });
  const data = { period: { id: 'p1', weekLabel: 'Test week', startDate: '2026-12-07', endDate: '2026-12-13', status }, version: { id: 'v1', status, versionNumber: 1 }, sessions: [
    { id: 's1', serviceTitle: 'Midweek service', serviceDate: '2026-12-09', startTime: '18:00', endTime: '20:00', locationName: 'Main Hall', requiredUshers: 1, assignments: [assignment(members[0], 'a1')] },
    { id: 's2', serviceTitle: 'Sunday service', serviceDate: '2026-12-13', startTime: '09:00', endTime: '11:00', locationName: 'Main Hall', requiredUshers: 1, assignments: [assignment(members[1], 'a2')] },
  ], reviewers: [], reviews: [], isReviewer: true, canPublish: false };
  if (saturday) Object.assign(data.sessions[0], { sessionKey: 'SATURDAY_SEATS', serviceDay: 'SATURDAY', serviceTitle: 'Saturday seat arrangement' });
  const defaults = { quotas: { TUESDAY_MIDWEEK: 8, THURSDAY_DIVINE: 8, SATURDAY_SEATS: 8, SUNDAY_SECOND: 15, SUNDAY_THIRD: 15 }, saturdayMonthlyMinimum: 2 };
  let settings = structuredClone(defaults);
  const writes: any[] = [];
  await page.addInitScript(user => {
    localStorage.setItem('tfhc_token', 'local-ui-test');
    localStorage.setItem('tfhc_user_profile', JSON.stringify(user));
    (window as any).__NEXT_PUBLIC_API_URL__ = 'http://127.0.0.1:43219';
  }, user);
  await page.route('http://127.0.0.1:43219/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let body: any = [];
    if (path === '/auth/me') body = user;
    if (path === '/timetable/admin/settings') {
      if (route.request().method() === 'PATCH') { settings = route.request().postDataJSON(); writes.push(settings); body = settings; }
      else body = { config: settings, defaults };
    }
    if (path === '/timetable/admin/saturday-progress') body = { month: '2026-12', monthlyMinimum: settings.saturdayMonthlyMinimum,
      totalMembers: 3, targetMet: 1, remainingAssignments: 3, saturdayDates: ['2026-12-05', '2026-12-12', '2026-12-19', '2026-12-26'],
      members: members.map((m, index) => ({ id: m.id, name: `${m.firstName} ${m.lastName}`, memberCode: m.memberCode,
        assignedCount: index, remaining: Math.max(0, settings.saturdayMonthlyMinimum - index), dates: index ? ['2026-12-05'] : [] })) };

    if (path === '/timetable/admin/current') {
      if (failRefresh && writes.length) return route.fulfill({ status: 403, json: { message: 'Refresh unavailable' } });
      body = data;
    }
    if (path === '/timetable/admin/assignment-members') body = members.map(m => ({ id: m.id, name: `${m.firstName} ${m.lastName}`, memberCode: m.memberCode }));
    if (path === '/timetable/admin/eligibility') body = { activeMembers: members, eligibleMembers: members, summary: { totalEligibleActive: 3 }, breakdownByReason: {} };
    if (path === '/timetable/admin/adjust') {
      const payload = route.request().postDataJSON(); writes.push(payload);
      if (reject) return route.fulfill({ status: 400, json: { message: 'Member is no longer available. Choose another member.' } });
      const session = data.sessions.find(s => s.id === payload.sessionId)!;
      session.assignments = [assignment(members.find(m => m.id === payload.newMemberId)!, 'a3')];
      body = session.assignments[0];
    }
    if (path === '/timetable/admin/swap-assignments') {
      writes.push(route.request().postDataJSON());
      data.sessions[0].assignments = [assignment(members[1], 'a1')];
      data.sessions[1].assignments = [assignment(members[0], 'a2')];
      body = { assignment1: data.sessions[0].assignments[0], assignment2: data.sessions[1].assignments[0] };
    }
    if (path === '/meetings/active-reminder') body = { hasActiveReminder: false };
    if (path.includes('unread')) body = { unreadCount: 0 };
    await route.fulfill({ json: body });
  });
  await page.goto('/admin/timetable');
  await expect(page.getByRole('heading', { name: 'Ushering Timetable Management' })).toBeVisible();
  return writes;
}

for (const status of ['PENDING_REVIEW', 'PUBLISHED']) {
  test(`click name, search and replace in ${status}`, async ({ page }) => {
    const writes = await fixture(page, status);
    await page.getByRole('button', { name: 'View Details', exact: true }).first().click();
    await page.getByRole('button', { name: 'Ada First', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Replace member' });
    const picker = dialog.getByRole('combobox', { name: 'Replacement member' });
    await picker.fill('003');
    await expect(dialog.getByRole('option', { name: 'Chidi Third (003)' })).toBeVisible();
    await expect(dialog.getByRole('option', { name: /Ada First/ })).toHaveCount(0);
    await picker.press('Enter');
    await dialog.getByRole('button', { name: 'Confirm Replacement' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Chidi Third', exact: true })).toBeVisible();
    expect(writes[0]).toMatchObject({ sessionId: 's1', existingMemberId: 'm1', newMemberId: 'm3' });
    if (status === 'PUBLISHED') await expect(page.getByText('Member replaced. The published timetable is updated.')).toBeVisible();
  });
  test(`search and swap in ${status}`, async ({ page }) => {
    const writes = await fixture(page, status);
    await page.getByRole('button', { name: 'Ada First', exact: true }).click();
    await page.getByRole('button', { name: 'Swap with another assigned member instead' }).click();
    const second = page.getByRole('combobox', { name: 'Usher 2', exact: true });
    await second.fill('002');
    await second.press('Enter');
    await page.getByRole('button', { name: 'Confirm Swap', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Swap Two Assigned Ushers' })).toHaveCount(0);
    expect(writes[0]).toMatchObject({ assignmentId1: 'a1', assignmentId2: 'a2' });
    await page.getByRole('button', { name: 'View Details', exact: true }).first().click();
    await expect(page.getByRole('button', { name: 'Bola Second', exact: true })).toBeVisible();
  });
}
test('replacement errors stay visible in the editor without losing selection', async ({ page }) => {
  await fixture(page, 'PUBLISHED', true);
  await page.getByRole('button', { name: 'Ada First', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Replace member' });
  const picker = dialog.getByRole('combobox', { name: 'Replacement member' });
  await picker.fill('Chidi'); await picker.press('Enter');
  await dialog.getByRole('button', { name: 'Confirm Replacement' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Member is no longer available. Choose another member.');
  await expect(picker).toHaveValue('Chidi Third (003)');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Ada First', exact: true })).toBeVisible();
});

test('a saved swap is not offered for retry when refresh fails', async ({ page }) => {
  const writes = await fixture(page, 'PUBLISHED', false, true);
  await page.getByRole('button', { name: 'Ada First', exact: true }).click();
  await page.getByRole('button', { name: 'Swap with another assigned member instead' }).click();
  const picker = page.getByRole('combobox', { name: 'Usher 2', exact: true });
  await picker.fill('Bola'); await picker.press('Enter');
  await page.getByRole('button', { name: 'Confirm Swap' }).click();
  await expect(page.getByRole('dialog', { name: 'Swap Two Assigned Ushers' })).toHaveCount(0);
  await expect(page.getByText('Your change was saved, but the updated timetable could not be loaded. Refresh the page to see it.')).toBeVisible();
  expect(writes).toHaveLength(1);
});

test('staffing defaults, minimum validation, saving and Saturday progress', async ({ page }) => {
  const writes = await fixture(page, 'PUBLISHED');
  await page.getByRole('button', { name: /Staffing & Saturday/ }).click();
  await expect(page.getByRole('heading', { name: 'Timetable settings' })).toBeVisible();
  const tuesday = page.getByRole('spinbutton', { name: 'Tuesday service', exact: true });
  await expect(tuesday).toHaveValue('8');
  await expect(page.getByRole('spinbutton', { name: 'Thursday service', exact: true })).toHaveValue('8');
  await expect(page.getByRole('spinbutton', { name: 'Saturday assignments per member per month' })).toHaveValue('2');
  await tuesday.fill('7'); await page.getByRole('button', { name: 'Save settings' }).click();
  expect(writes).toHaveLength(0);
  await tuesday.fill('10'); await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved. They apply when you next generate a timetable.')).toBeVisible();
  expect(writes[0].quotas.TUESDAY_MIDWEEK).toBe(10);
  await page.getByRole('button', { name: 'Restore defaults' }).click();
  await expect(tuesday).toHaveValue('8');
  expect(writes).toHaveLength(1);
  await page.getByRole('searchbox', { name: 'Search Saturday members' }).fill('002');
  await expect(page.getByRole('row').filter({ hasText: 'Bola Second' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Ada First' })).toHaveCount(0);
});

test('Saturday is an editable individual roster without Group A or Group B', async ({ page }) => {
  await fixture(page, 'PUBLISHED', false, false, true);
  await expect(page.getByText('Saturday Chair Arrangement: 1 members')).toBeVisible();
  await expect(page.getByText(/Group A|Group B/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Ada First', exact: true }).click();
  const picker = page.getByRole('combobox', { name: 'Replacement member' });
  await picker.fill('003'); await picker.press('Enter');
  await page.getByRole('button', { name: 'Confirm Replacement' }).click();
  await expect(page.getByRole('button', { name: 'Chidi Third', exact: true })).toBeVisible();
});

for (const manager of ['Aanu', 'Daniel', 'Paseda', 'Comfort']) {
  test(manager + ' can open review and management as a non-super-admin', async ({ page }) => {
    await fixture(page, 'PENDING_REVIEW', false, false, false, manager);
    await expect(page.getByRole('button', { name: 'Manage staffing', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish Roster', exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Swap Ushers', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Review and approve', exact: true }).click();
    await expect(page.getByText('Approve Timetable', { exact: true })).toBeVisible();
    await expect(page.getByText('Reject / Request Changes', { exact: true })).toBeVisible();
  });
}
