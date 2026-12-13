'use client';
import { useEffect, useState } from 'react';

// Selects work consistently in mobile browsers and installed PWAs, including
// environments where the native date-picker dialog does not open.
export function ExcuseDateField({ label, value, onChange, required = true }: { label: string; required?: boolean; value: string; onChange(value: string): void }) {
  const [parts, setParts] = useState(() => value.split('-'));
  useEffect(() => { setParts(value ? value.split('-') : []); }, [value]);
  const [year = '', month = '', day = ''] = parts;
  const currentYear = new Date().getFullYear();
  const years = Array.from(new Set([...Array.from({ length: 7 }, (_, i) => currentYear - 1 + i), ...(year ? [Number(year)] : [])])).sort();
  const days = year && month ? new Date(Number(year), Number(month), 0).getDate() : 31;
  function update(index: number, next: string) {
    const nextParts = [year, month, day]; nextParts[index] = next;
    if (nextParts[0] && nextParts[1] && Number(nextParts[2]) > new Date(Number(nextParts[0]), Number(nextParts[1]), 0).getDate()) nextParts[2] = '';
    setParts(nextParts);
    onChange(nextParts.every(Boolean) ? nextParts.join('-') : '');
  }
  const style = 'w-full rounded-xl border border-outline-variant/30 bg-surface-container-lowest p-3 text-xs focus:outline-none focus:ring-2 focus:ring-primary';
  return <fieldset className="space-y-1.5"><legend className="text-xs font-bold text-slate-700 dark:text-slate-300">{label}{required ? ' *' : ''}</legend>
    <div className="grid grid-cols-3 gap-2">
      <select required={required || parts.some(Boolean)} aria-label={`${label} day`} className={style} value={day} onChange={e => update(2, e.target.value)}><option value="">Day</option>{Array.from({length:days},(_,i)=>String(i+1).padStart(2,'0')).map(d=><option key={d} value={d}>{Number(d)}</option>)}</select>
      <select required={required || parts.some(Boolean)} aria-label={`${label} month`} className={style} value={month} onChange={e => update(1, e.target.value)}><option value="">Month</option>{Array.from({length:12},(_,i)=><option key={i} value={String(i+1).padStart(2,'0')}>{new Date(2000,i,1).toLocaleString('en',{month:'short'})}</option>)}</select>
      <select required={required || parts.some(Boolean)} aria-label={`${label} year`} className={style} value={year} onChange={e => update(0, e.target.value)}><option value="">Year</option>{years.map(y=><option key={y} value={y}>{y}</option>)}</select>
    </div>
  </fieldset>;
}
