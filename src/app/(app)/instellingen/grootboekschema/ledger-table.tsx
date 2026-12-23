'use client';

import { useState, useTransition } from 'react';
import { Field, FormError } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { ActionResult } from '@/lib/action';
import type { LedgerAccount } from '@/services/ledger-accounts';
import { addAccount, removeAccount, renameAccount, setAccountArchived } from './actions';

const TYPES = [
  { value: 'asset', label: 'Activa' },
  { value: 'liability', label: 'Passiva' },
  { value: 'equity', label: 'Eigen vermogen' },
  { value: 'revenue', label: 'Opbrengsten' },
  { value: 'expense', label: 'Kosten' },
] as const;
const typeLabel = (t: string) => TYPES.find((x) => x.value === t)?.label ?? t;

export function LedgerTable({ accounts }: { accounts: LedgerAccount[] }) {
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<(typeof TYPES)[number]['value']>('expense');
  const [pending, start] = useTransition();

  function run(fn: () => Promise<ActionResult>, after?: () => void) {
    setError(null);
    start(async () => {
      const r = await fn();
      if (r.ok) after?.();
      else setError(r.error);
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader><CardTitle>Rekening toevoegen</CardTitle></CardHeader>
        <CardContent>
          <form
            className="grid items-end gap-4 sm:grid-cols-[8rem_1fr_12rem_auto]"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => addAccount({ code, name, type }), () => { setCode(''); setName(''); });
            }}
          >
            <Field label="Code" htmlFor="account-code"><Input id="account-code" value={code} onChange={(e) => setCode(e.target.value)} required /></Field>
            <Field label="Naam" htmlFor="account-name"><Input id="account-name" value={name} onChange={(e) => setName(e.target.value)} required /></Field>
            <Field label="Type" htmlFor="account-type">
              <NativeSelect id="account-type" value={type} onChange={(e) => setType(e.target.value as typeof type)}>
                {TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </NativeSelect>
            </Field>
            <Button type="submit" disabled={pending}>Rekening toevoegen</Button>
          </form>
        </CardContent>
      </Card>
      <FormError error={error} />
      <Table data-testid="ledger-accounts">
        <TableHeader>
          <TableRow>
            <TableHead>Code</TableHead>
            <TableHead>Naam</TableHead>
            <TableHead>Type</TableHead>
            <TableHead className="text-right">Acties</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {accounts.map((a) => (
            <TableRow key={a.id} data-testid="ledger-account" className={a.archived ? 'text-muted-foreground' : undefined}>
              <TableCell className="font-mono">{a.code}</TableCell>
              <TableCell>
                {editing === a.id ? (
                  <form
                    className="flex gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      run(() => renameAccount(a.id, editName), () => setEditing(null));
                    }}
                  >
                    <Input aria-label={`Naam van rekening ${a.code}`} value={editName} onChange={(e) => setEditName(e.target.value)} required />
                    <Button type="submit" size="sm" disabled={pending}>Opslaan</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>Annuleren</Button>
                  </form>
                ) : (
                  <>
                    {a.name} {a.archived && <Badge variant="secondary">Gearchiveerd</Badge>}
                  </>
                )}
              </TableCell>
              <TableCell>{typeLabel(a.type)}</TableCell>
              <TableCell className="text-right">
                <div className="flex justify-end gap-1">
                  <Button size="sm" variant="ghost" disabled={pending} onClick={() => { setEditing(a.id); setEditName(a.name); }}>Naam wijzigen</Button>
                  <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => setAccountArchived(a.id, !a.archived))}>{a.archived ? 'Herstellen' : 'Archiveren'}</Button>
                  <Button size="sm" variant="destructive" disabled={pending} onClick={() => run(() => removeAccount(a.id))}>Verwijderen</Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
