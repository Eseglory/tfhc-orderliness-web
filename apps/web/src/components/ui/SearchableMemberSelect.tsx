'use client';

import React, { useEffect, useId, useState } from 'react';

/** A keyboard-accessible picker that searches names, member codes and services. */
export function SearchableMemberSelect({ label, value, options, onChange, disabled = false }: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const selected = options.find(option => option.value === value);
  const matches = options.filter(option => option.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const choose = (next: string) => { onChange(next); setOpen(false); setQuery(''); };
  useEffect(() => {
    if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open, id]);

  return (
    <div className="relative" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false);
    }}>
      <label htmlFor={id} className="block mb-1 text-xs font-bold text-slate-700 dark:text-slate-300">{label}</label>
      <input
        id={id} role="combobox" autoComplete="off" disabled={disabled}
        aria-expanded={open} aria-controls={`${id}-options`} aria-autocomplete="list"
        aria-activedescendant={open && matches[active] ? `${id}-${active}` : undefined}
        value={open ? query : selected?.label || ''}
        placeholder="Search by name, member code or service"
        onFocus={() => { setOpen(true); setQuery(''); setActive(0); }}
        onClick={() => { if (!open) { setOpen(true); setQuery(''); setActive(0); } }}
        onChange={event => { setQuery(event.target.value); onChange(''); setActive(0); setOpen(true); }}
        onKeyDown={event => {
          if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); setOpen(true);
            setActive(index => Math.max(0, Math.min(matches.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))));
          }
          if (event.key === 'Enter' && open) {
            event.preventDefault(); if (matches[active]) choose(matches[active].value);
          }
        }}
        className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 p-3 text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-red-500"
      />
      {open && (
        <ul id={`${id}-options`} role="listbox" aria-label={label} className="relative z-50 mt-1 max-h-52 w-full overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-700 dark:bg-slate-800">
          {matches.map((option, index) => (
            <li key={option.value} id={`${id}-${index}`} role="option" aria-selected={option.value === value}
              onMouseDown={event => event.preventDefault()} onClick={() => choose(option.value)}
              className={`cursor-pointer px-3 py-2 text-sm text-slate-900 dark:text-white ${index === active ? 'bg-red-50 dark:bg-slate-700' : ''}`}
            >{option.label}</li>
          ))}
          {!matches.length && <li role="presentation" className="p-3 text-sm text-slate-500">No matching members available.</li>}
        </ul>
      )}
    </div>
  );
}
