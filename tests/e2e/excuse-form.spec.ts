import { test, expect, Page } from '@playwright/test';
async function setup(page: Page, failMeetings = false) {
 const user = { userId: 'test-user', memberId: 'test-member', role: 'MEMBER', permissions: [], firstName: 'Test' };
 const writes: any[] = [];
 await page.addInitScript(user => { localStorage.setItem('tfhc_token','local-test'); localStorage.setItem('tfhc_user_profile',JSON.stringify(user)); (window as any).__NEXT_PUBLIC_API_URL__='http://127.0.0.1:43219'; }, user);
 await page.route('http://127.0.0.1:43219/**', async route => {
  const path = new URL(route.request().url()).pathname;
  if(path === '/meetings' && failMeetings) return route.fulfill({status:503,json:{message:'Services temporarily unavailable'}});
  let body: any = [];
  if(path === '/auth/me') body=user;
  if(path === '/meetings') body=[{id:'service-1',title:'Sunday Service',startTime:'2026-12-20T09:00:00Z',status:'SCHEDULED'}];
  if(path === '/meetings/active-reminder') body={hasActiveReminder:false};
  if(path.includes('unread')) body={unreadCount:0};
  if(path === '/excuses' && route.request().method()==='POST') { writes.push(route.request().postDataJSON()); body={id:'request-1',status:'PENDING'}; }
  await route.fulfill({json:body});
 });
 await page.goto('/member/submit-excuse');
 return writes;
}
test('member submits a specific service excuse',async({page})=>{
 const writes=await setup(page);
 await page.getByLabel('Select Meeting / Service').selectOption('service-1');
 await page.getByLabel('Reason Category').selectOption('WORK');
 await page.getByLabel('Detailed Explanation').fill('My work shift overlaps the service.');
 await page.getByRole('button',{name:'Submit Excuse for Review'}).click();
 await expect(page.getByText('Absence request submitted successfully for leadership review.')).toBeVisible();
 expect(writes).toHaveLength(1);
 expect(writes[0]).toMatchObject({meetingId:'service-1',requestType:'MEETING'});
});
test('date range includes the entire final day in Lagos',async({page})=>{
 const writes=await setup(page);
 await page.getByRole('button',{name:'Leave / Date Range'}).click();
 await chooseDate(page, 'From (Start Date)');
 await chooseDate(page, 'To (End Date)');
 await page.getByLabel('Reason Category').selectOption('TRAVEL');
 await page.getByLabel('Detailed Explanation').fill('Away for the full day.');
 await page.getByRole('button',{name:'Submit Excuse for Review'}).click();
 await expect(page.getByText('Absence request submitted successfully for leadership review.')).toBeVisible();
 expect(writes[0].startDate).toBe('2026-12-19T23:00:00.000Z');
 expect(writes[0].endDate).toBe('2026-12-20T22:59:59.999Z');
});
test('service loading failure offers retry and date range',async({page})=>{
 await setup(page,true);
 await expect(page.getByText('Services temporarily unavailable')).toBeVisible();
 await expect(page.getByRole('button',{name:'Retry loading services'})).toBeVisible();
 await page.getByRole('button',{name:'Leave / Date Range'}).click();
 await expect(page.getByLabel('From (Start Date) day')).toBeVisible();
});

async function chooseDate(page: Page, label: string) {
 await page.getByLabel(label+' day',{exact:true}).selectOption('20');
 await page.getByLabel(label+' month',{exact:true}).selectOption('12');
 await page.getByLabel(label+' year',{exact:true}).selectOption('2026');
}
test('one-day excuse works without a listed service',async({page})=>{
 const writes=await setup(page,true);
 await chooseDate(page,'Absence date');
 await page.getByLabel('Reason Category').selectOption('FAMILY');
 await page.getByLabel('Detailed Explanation').fill('Family commitment all day.');
 await page.getByRole('button',{name:'Submit Excuse for Review'}).click();
 await expect(page.getByText('Absence request submitted successfully for leadership review.')).toBeVisible();
 expect(writes[0]).toMatchObject({requestType:'GENERAL_UNAVAILABILITY',startDate:'2026-12-19T23:00:00.000Z',endDate:'2026-12-20T22:59:59.999Z'});
});
