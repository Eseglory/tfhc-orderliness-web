import { test, expect, Page } from '@playwright/test';

async function fixture(page: Page, status: string, reject = false, failRefresh = false) {
  const user = { userId: 'admin', email: 'editor@example.test', role: 'ADMIN', isSuperAdmin: true, permissions: ['*'], accessRoles: [], firstName: 'Editor' };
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
    if (path === '/timetable/admin/current') {
      if (failRefresh && writes.length) return route.fulfill({ status: 403, json: { message: 'Refresh unavailable' } });
      body = data;
    }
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
