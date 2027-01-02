'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Field } from '@/components/form-bits';
import { Input } from '@/components/ui/input';

export interface ComboOption {
  value: string;
  label: string;
}

/**
 * A small keyboard combobox: typing filters, arrows move, Enter chooses the highlighted option
 * and then calls onCommit with the chosen value.
 */
export function Combobox({
  id,
  label,
  options,
  value,
  onChange,
  onCommit,
  autoFocus,
  note,
}: {
  id: string;
  label: string;
  options: ComboOption[];
  /** Null: nothing is chosen. Nothing is highlighted either, so Enter does not choose for the user. */
  value: string | null;
  onChange: (value: string) => void;
  onCommit: (value: string) => void;
  autoFocus?: boolean;
  /** A line under the field, which the open list leaves visible. */
  note?: string;
}) {
  const listId = useId();
  const ref = useRef<HTMLInputElement>(null);
  const selected = options.find((o) => o.value === value);
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const none = value === null ? -1 : 0;

  const filtered = useMemo(() => {
    const q = (query ?? '').trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => o.label.toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  function choose(o: ComboOption) {
    onChange(o.value);
    setQuery(null);
    setOpen(false);
    onCommit(o.value);
  }

  return (
    <Field label={label} htmlFor={id}>
      <Input
        ref={ref}
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && filtered[active] ? `${listId}-${filtered[active]!.value}` : undefined}
        autoComplete="off"
        aria-describedby={note ? `${listId}-note` : undefined}
        value={query ?? selected?.label ?? ''}
        onFocus={(e) => {
          e.currentTarget.select();
          setOpen(true);
          setActive(Math.max(none, options.findIndex((o) => o.value === value)));
        }}
        onBlur={() => {
          setOpen(false);
          setQuery(null);
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          setActive(e.target.value.trim() ? 0 : none);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(a + 1, filtered.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            const pick = filtered[active];
            // Without a match nothing is highlighted, so Enter does nothing.
            if (open) {
              if (pick) choose(pick);
            } else if (selected) onCommit(selected.value);
          }
        }}
      />
      {note && <p id={`${listId}-note`} className="px-3 pb-2 text-xs hyphens-auto wrap-anywhere text-warning">{note}</p>}
      {open && (
        <ul id={listId} role="listbox" aria-label={`${label} (opties)`} className="absolute top-full z-20 mt-1 max-h-56 w-full overflow-auto rounded-lg border border-input bg-popover p-1 shadow-md text-sm">
          {filtered.length === 0 && <li className="px-2 py-1 text-muted-foreground">Geen resultaten</li>}
          {filtered.map((o, i) => (
            <li
              key={o.value}
              id={`${listId}-${o.value}`}
              role="option"
              aria-selected={i === active}
              className={`cursor-pointer px-2 py-1 max-md:py-2.5 ${i === active ? 'bg-muted' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(o);
              }}
              // Not onMouseEnter: that also fires when the list opens under a pointer that does not move.
              onMouseMove={() => setActive(i)}
            >
              {o.label}
            </li>
          ))}
        </ul>
      )}
    </Field>
  );
}
