'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { fetchApi } from '../../lib/api';

const services = [
  ['TUESDAY_MIDWEEK', 'Tuesday service', 8], ['THURSDAY_DIVINE', 'Thursday service', 8],
  ['SATURDAY_SEATS', 'Saturday seat arrangement', 8], ['SUNDAY_SECOND', 'Sunday second service', 15],
  ['SUNDAY_THIRD', 'Sunday third service', 15],
] as const;
type Settings = { quotas: Record<string, number>; saturdayMonthlyMinimum: number };
type Progress = { month: string; monthlyMinimum: number; totalMembers: number; targetMet: number;
  remainingAssignments: number; saturdayDates: string[];
  members: Array<{ id: string; name: string; memberCode: string; assignedCount: number; remaining: number; dates: string[] }> };

export function TimetableSettingsPanel({ canManage }: { canManage: boolean }) {
  const [config, setConfig] = useState<Settings | null>(null);
  const [defaults, setDefaults] = useState<Settings | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [month, setMonth] = useState(() => new Date(Date.now() + 3600000).toISOString().slice(0, 7));
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [progressError, setProgressError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [loadingProgress, setLoadingProgress] = useState(false);
  const loadSettings = useCallback(async () => {
    setError('');
    try {
      const data = await fetchApi<{ config: Settings; defaults: Settings }>('/timetable/admin/settings');
      setConfig(data.config); setDefaults(data.defaults);
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not load settings'); }
  }, []);
  useEffect(() => { void loadSettings(); }, [loadSettings]);
  useEffect(() => {
    let current = true;
    setLoadingProgress(true); setProgressError(''); setProgress(null);
    fetchApi<Progress>(`/timetable/admin/saturday-progress?month=${month}`)
      .then(data => { if (current) setProgress(data); })
      .catch(err => { if (current) setProgressError(err instanceof Error ? err.message : 'Could not load Saturday progress'); })
      .finally(() => { if (current) setLoadingProgress(false); });
    return () => { current = false; };
  }, [month, message]);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!config || !canManage || saving) return;
    setSaving(true); setError(''); setMessage('');
    try {
      const saved = await fetchApi<Settings>('/timetable/admin/settings', { method: 'PATCH', body: JSON.stringify({
        quotas: config.quotas, saturdayMonthlyMinimum: config.saturdayMonthlyMinimum,
      }) });
      setConfig(saved); setMessage('Settings saved. They apply when you next generate a timetable.');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not save settings'); }
    finally { setSaving(false); }
  };
  const inputClass = 'w-full rounded-xl border border-slate-300 bg-white p-3 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-white disabled:opacity-60';
  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-lg font-black">Timetable settings</h2>
        <p className="mt-1 text-sm text-slate-500">Keep the defaults or increase staffing. Saving settings leaves existing timetables unchanged; admins can still replace or swap individual members.</p>
        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error} {!config && <button onClick={loadSettings} className="underline">Retry</button>}</p>}
        {message && <p role="status" className="mt-3 text-sm text-emerald-700">{message}</p>}
        {!config && !error && <p className="mt-4" role="status">Loading staffing settings…</p>}
        {config && <form onSubmit={save} className="mt-5 space-y-5">
          <fieldset disabled={!canManage || saving} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {services.map(([key, label, floor]) => <label key={key} className="text-sm font-bold">
              {label}
              <input type="number" aria-label={label} required min={floor} max={500} step={1} value={Number.isFinite(config.quotas[key]) ? config.quotas[key] : ''}
                onChange={event => setConfig({ ...config, quotas: { ...config.quotas, [key]: event.target.value === '' ? NaN : Number(event.target.value) } })}
                className={`${inputClass} mt-1`} />
              <span className="mt-1 block text-xs font-normal text-slate-500">Default minimum: {floor} members{key === 'SATURDAY_SEATS' ? '. Automatically increased for the monthly target.' : ''}</span>
            </label>)}
            <label className="text-sm font-bold">Saturday assignments per member per month
              <input aria-label="Saturday assignments per member per month" type="number" required min={2} max={4} step={1}
                value={config.saturdayMonthlyMinimum} onChange={event => setConfig({ ...config, saturdayMonthlyMinimum: Number(event.target.value) })} className={`${inputClass} mt-1`} />
              <span className="mt-1 block text-xs font-normal text-slate-500">Default: 2. Every active member is included.</span>
            </label>
          </fieldset>
          {canManage && <div className="flex flex-wrap justify-end gap-3">
            <button type="button" disabled={saving} onClick={() => { if (defaults) { setConfig({ quotas: { ...defaults.quotas }, saturdayMonthlyMinimum: defaults.saturdayMonthlyMinimum }); setMessage(''); } }} className="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold">Restore defaults</button>
            <button type="submit" disabled={saving} className="rounded-xl bg-red-600 px-5 py-2 text-sm font-bold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Save settings'}</button>
          </div>}
        </form>}
      </section>
      <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><h2 className="text-lg font-black">Saturday monthly progress</h2>
            <p className="mt-1 text-sm text-slate-500">Individual assignments across current timetables, including drafts. These counts track scheduling, not attendance.</p></div>
          <label className="text-sm font-bold">Month<input type="month" aria-label="Saturday progress month" value={month} onChange={event => { if (event.target.value) setMonth(event.target.value); }} className={`${inputClass} mt-1`} /></label>
        </div>
        {loadingProgress && <p role="status" className="mt-4">Loading Saturday progress…</p>}
        {progressError && <p role="alert" className="mt-4 text-red-600">{progressError}</p>}
        {progress && <>
          <div className="my-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[['Active members', progress.totalMembers], ['Monthly minimum', progress.monthlyMinimum], ['Target met', progress.targetMet], ['Assignments still needed', progress.remainingAssignments]].map(([label, count]) => <div key={label} className="rounded-xl bg-slate-50 p-3 dark:bg-slate-800"><div className="text-2xl font-black">{count}</div><div className="text-xs text-slate-500">{label}</div></div>)}
          </div>
          <p className="mb-4 text-sm text-slate-500">Members below target are prioritized in the next Saturday timetable. If too few Saturdays remain, the timetable shows a staffing note. Replacements update these counts.</p>
          <input type="search" aria-label="Search Saturday members" placeholder="Search by member name or code" value={search} onChange={event => setSearch(event.target.value)} className={inputClass} />
          <div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b border-slate-200"><th className="p-3">Member</th><th className="p-3">Scheduled Saturdays</th><th className="p-3">Progress</th></tr></thead>
            <tbody>{progress.members.filter(member => `${member.name} ${member.memberCode}`.toLowerCase().includes(search.toLowerCase())).map(member => <tr key={member.id} className="border-b border-slate-100 dark:border-slate-800">
              <td className="p-3 font-bold">{member.name}<span className="block text-xs font-normal text-slate-500">{member.memberCode}</span></td>
              <td className="p-3">{member.dates.length ? member.dates.map(date => Number(date.slice(-2))).join(', ') : 'Not yet scheduled'}</td>
              <td className={`p-3 font-bold ${member.remaining ? 'text-amber-700' : 'text-emerald-700'}`}>{member.assignedCount} / {progress.monthlyMinimum} · {member.remaining ? `${member.remaining} more needed` : 'Target met'}</td>
            </tr>)}</tbody></table></div>
        </>}
      </section>
    </div>
  );
}
