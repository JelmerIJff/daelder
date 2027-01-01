'use client';

import { useRouter } from 'next/navigation';
import { useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { Field, FormError } from '@/components/form-bits';
import { PartnerFields, type PartnerRow } from '@/components/partner-fields';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { KOR_INVOICE_NOTE, korDayChoices } from '@/core/kor';
import { LEGAL_FORMS } from '@/core/legal-forms';
import { MIN_PARTNERS, validatePartners } from '@/core/partners';
import type { ErrorDetail } from '@/lib/action';
import { partnersFromRows } from '@/lib/partner-input';
import { AUTH_TITLE, AuthColumn } from '../login/auth-column';
import { completeSetup, type SetupField, type SetupValues } from './actions';
import { VAT_CHOICES, vatRefusal } from './vat-choices';

const noSubscription = () => () => {};

const FIELDSET = 'w-full border-t border-rule dark:[color-scheme:dark]';
const LEGEND = 'float-left w-full px-2 py-2.5 font-semibold';
const RADIO_ROW = 'group clear-left flex cursor-pointer gap-3 border-b px-2 py-2 has-checked:bg-mark has-checked:text-mark-foreground';

const dutchDate = (iso: string) => new Intl.DateTimeFormat('nl-NL', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));

/** The id of the text below the answers, for the answers that have one. */
const VAT_HINTS: Record<string, string | undefined> = { none: 'without-vat-hint', kor: 'kor-hint' };

interface Refusal {
  message: string;
  field?: SetupField;
  details?: ErrorDetail[];
}

/** `today`: the date in the Netherlands. */
export function Setup({ initial, today }: { initial: SetupValues; today: string }) {
  const router = useRouter();
  const [v, setV] = useState(initial);
  const [partners, setPartners] = useState<PartnerRow[]>(() => initial.partners.map((p, i) => ({ ...p, key: `row-${i}` })));
  const [editingDate, setEditingDate] = useState(false);
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [pending, setPending] = useState(false);
  // False in the server HTML: a submit before React runs would put the name in the address of the page.
  const ready = useSyncExternalStore(noSubscription, () => true, () => false);
  const blocked = vatRefusal(v.vatPeriod);
  const korDays = korDayChoices(v.bookkeepingStartDate || null, today);
  // A chosen day that another start date leaves out counts as the start of the books.
  const korFrom = korDays.includes(v.korFrom) ? v.korFrom : '';

  function editDate() {
    flushSync(() => setEditingDate(true));
    document.getElementById('bookkeepingStartDate')?.focus();
  }

  function refuse(refusal: Refusal) {
    const { field } = refusal;
    flushSync(() => {
      setRefused(refusal);
      if (field === 'bookkeepingStartDate') setEditingDate(true);
    });
    if (field === 'name' || field === 'korFrom' || field === 'bookkeepingStartDate') document.getElementById(field)?.focus();
    else if (field) document.querySelector<HTMLInputElement>(`input[name="${field}"]:checked`)?.focus();
  }

  async function save(target: string) {
    if (v.name.trim() === '') return refuse({ field: 'name', message: 'Vul een naam in.' });
    const partnerErrors = v.legalForm === 'partnership' ? validatePartners(partnersFromRows(partners)) : [];
    if (partnerErrors.length > 0) return refuse({ message: partnerErrors.join(' ') });
    // An incomplete date reads as empty; do not save that as "no start date".
    const date = document.getElementById('bookkeepingStartDate') as HTMLInputElement | null;
    if (date?.validity.badInput) return refuse({ field: 'bookkeepingStartDate', message: 'Vul een geldige datum in.' });
    setRefused(null);
    setPending(true);
    try {
      const r = await completeSetup({ ...v, korFrom, partners: partners.map(({ name, percentage }) => ({ name, percentage })) });
      if (!r.ok) {
        refuse({ field: r.field, message: r.error, details: r.details });
        setPending(false);
        return;
      }
      // Stays pending until the next page is there.
      router.push(target);
      router.refresh();
    } catch {
      setRefused({ message: 'Opslaan is niet gelukt. Probeer het opnieuw.' });
      setPending(false);
    }
  }

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (blocked) return;
    const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    void save(submitter?.value === 'import' ? '/instellingen/import' : '/');
  }

  const error = <FormError error={refused?.message ?? null} details={refused?.details} />;
  const disabled = !ready || pending || !!blocked;

  return (
    <AuthColumn>
      <h1 className={`${AUTH_TITLE} max-lg:text-4xl`}>Bijna klaar</h1>
      <p>Hiermee zetten we je boekhouding goed klaar.</p>

      {/* noValidate: the messages are our own, in Dutch. */}
      <form onSubmit={submit} noValidate className="mt-6 flex w-full flex-col gap-6 text-base leading-6">
        <div className="flex flex-col gap-2">
          <Field label="Naam van je bedrijf of organisatie" htmlFor="name" className="w-full">
            <Input
              id="name"
              name="name"
              value={v.name}
              onChange={(e) => setV((p) => ({ ...p, name: e.target.value }))}
              aria-invalid={refused?.field === 'name' || undefined}
              required
              maxLength={200}
              autoComplete="organization"
            />
          </Field>
          {refused?.field === 'name' && error}
        </div>

        <fieldset className={FIELDSET}>
          <legend className={LEGEND}>Rechtsvorm</legend>
          {LEGAL_FORMS.map((form) => (
            <label key={form.id} className={`${RADIO_ROW} items-start`}>
              <Choice
                type="radio"
                name="legalForm"
                value={form.id}
                checked={v.legalForm === form.id}
                onChange={() => setV((p) => ({ ...p, legalForm: form.id }))}
                aria-labelledby={`${form.id}-name`}
                aria-describedby={`${form.id}-description`}
                className="mt-1 size-4 shrink-0 has-checked:accent-mark-foreground"
              />
              <span className="flex min-w-0 flex-col">
                <span id={`${form.id}-name`} className="font-semibold">{form.name}</span>
                <span id={`${form.id}-description`} className="text-sm text-muted-foreground group-has-checked:text-mark-foreground">
                  {form.description}
                </span>
              </span>
            </label>
          ))}
        </fieldset>

        {v.legalForm === 'partnership' && (
          <section aria-labelledby="partners-heading" className="flex flex-col gap-3">
            <h2 id="partners-heading" className="text-lg">Vennoten</h2>
            <p className="text-sm">Twee tot negen vennoten met hun aandeel in de winst. Aanpassen kan later bij Instellingen.</p>
            <PartnerFields rows={partners} onChange={setPartners} canRemove={() => partners.length > MIN_PARTNERS} />
          </section>
        )}

        <fieldset className={FIELDSET}>
          <legend className={LEGEND}>Doe je btw-aangifte?</legend>
          {VAT_CHOICES.map((choice) => (
            <label key={choice.value} className={`${RADIO_ROW} items-center`}>
              <Choice
                type="radio"
                name="vatPeriod"
                value={choice.value}
                checked={v.vatPeriod === choice.value}
                onChange={() => setV((p) => ({ ...p, vatPeriod: choice.value }))}
                aria-describedby={v.vatPeriod !== choice.value ? undefined : choice.refusal ? 'vat-refused' : VAT_HINTS[choice.value]}
                className="size-4 shrink-0 has-checked:accent-mark-foreground"
              />
              {choice.label}
            </label>
          ))}
          <div aria-live="polite">
            {blocked && (
              <p id="vat-refused" data-testid="vat-refused" className="mt-3 rounded-lg bg-muted px-4 py-3 text-sm">
                {blocked}
              </p>
            )}
            {v.vatPeriod === 'none' && (
              <p id="without-vat-hint" className="mt-3 px-2 text-sm">
                Btw op je inkopen hoort dan bij de kosten en je facturen hebben geen btw. Deze keuze ligt vast na de eerste boeking. Verwacht je binnenkort btw te moeten rekenen, kies dan nu al Ja: je kunt daar ook zonder btw boeken. Daelder beoordeelt niet of je btw-plichtig bent.
              </p>
            )}
            {v.vatPeriod === 'kor' && (
              <>
                <Field label="De KOR geldt vanaf" htmlFor="korFrom" className="mt-3 w-full max-w-72 text-sm">
                  <NativeSelect
                    id="korFrom"
                    name="korFrom"
                    value={korFrom}
                    onChange={(e) => setV((p) => ({ ...p, korFrom: e.target.value }))}
                    aria-invalid={refused?.field === 'korFrom' || undefined}
                    aria-describedby="kor-hint"
                  >
                    <option value="">de start van mijn boekhouding</option>
                    {korDays.map((day) => <option key={day} value={day}>{dutchDate(day)}</option>)}
                  </NativeSelect>
                </Field>
                <div id="kor-hint" className="mt-3 flex flex-col gap-2 px-2 text-sm wrap-anywhere">
                  <p>
                    {korFrom === ''
                      ? `Je boekt zonder btw: btw op je inkopen hoort bij de kosten en je facturen hebben geen btw. Op je facturen zet Daelder: "${KOR_INVOICE_NOTE}" Uitzetten kan bij Instellingen. Deze keuze ligt vast na de eerste boeking.`
                      : `Tot ${dutchDate(korFrom)} doe je btw-aangifte per kwartaal. Vanaf die dag boek je zonder btw en sluit je geen kwartalen meer af. Op je facturen zonder btw zet Daelder: "${KOR_INVOICE_NOTE}" Uitzetten kan bij Instellingen. De datum pas je aan bij Instellingen, tot je vanaf die dag hebt geboekt.`}
                  </p>
                  <p>
                    Daelder houdt de omzetgrens van EUR 20.000 niet bij en maakt geen aangifte die je los aanvraagt, bijvoorbeeld voor btw die naar jou is verlegd. Stopt de KOR, dan begin je in Daelder een nieuwe administratie.
                  </p>
                </div>
              </>
            )}
          </div>
        </fieldset>

        {editingDate ? (
          <Field label="Startdatum" htmlFor="bookkeepingStartDate" className="w-full max-w-72 text-sm">
            <Input
              id="bookkeepingStartDate"
              name="bookkeepingStartDate"
              type="date"
              value={v.bookkeepingStartDate}
              onChange={(e) => setV((p) => ({ ...p, bookkeepingStartDate: e.target.value }))}
              aria-invalid={refused?.field === 'bookkeepingStartDate' || undefined}
              aria-describedby="start-date-hint"
              className="dark:[color-scheme:dark]"
            />
            <p id="start-date-hint" className="px-3 pb-2 text-xs text-muted-foreground">
              Banktransacties van vóór deze datum slaat Daelder over bij het importeren.
            </p>
          </Field>
        ) : (
          <p className="flex flex-wrap items-baseline gap-x-3 px-2 text-sm">
            {v.bookkeepingStartDate ? `Je boekhouding begint op ${dutchDate(v.bookkeepingStartDate)}.` : 'Je boekhouding heeft geen startdatum.'}
            <Button type="button" variant="link" className="h-auto px-0" onClick={editDate} disabled={!ready}>Wijzig</Button>
          </p>
        )}

        {refused?.field !== 'name' && error}

        <div className="flex flex-col items-start gap-3">
          <Button type="submit" value="home" size="lg" className="h-14 px-7 text-lg" disabled={disabled} aria-describedby={blocked ? 'vat-refused' : undefined}>
            {pending ? 'Bezig met opslaan...' : 'Naar mijn boekhouding'}
          </Button>
          <div className="mt-2 flex flex-col items-start gap-1.5">
            <Button type="submit" value="import" variant="outline" className="h-auto min-h-10.5 py-2 text-left whitespace-normal" disabled={disabled}>
              Opslaan en oude boekhouding importeren
            </Button>
            <p className="text-sm text-muted-foreground">Voor wie overstapt van een ander pakket: met een auditfile (XAF), ook midden in een jaar, of zonder auditfile per 1 januari.</p>
          </div>
        </div>
      </form>
    </AuthColumn>
  );
}
