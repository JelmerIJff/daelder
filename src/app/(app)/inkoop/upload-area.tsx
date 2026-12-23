'use client';

import { CameraIcon, UploadIcon } from 'lucide-react';
import { useRef, useState, useTransition } from 'react';
import { FormError } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { uploadDocument } from './actions';

const MAX_BYTES = 20 * 1024 * 1024;

export function UploadArea() {
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pending, start] = useTransition();
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);

  function upload(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (file.size > MAX_BYTES) return setError('Het bestand is groter dan 20 MB.');
    const data = new FormData();
    data.set('file', file);
    start(async () => {
      const r = await uploadDocument(data);
      if (r && !r.ok) setError(r.error);
    });
  }

  function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    upload(e.target.files?.[0]);
    e.target.value = '';
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        data-testid="upload-area"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          upload(e.dataTransfer.files[0]);
        }}
        className={`flex flex-col items-center gap-3 rounded-xl border-2 border-dashed p-8 text-center transition-colors ${dragging ? 'border-primary bg-muted' : 'border-border'}`}
      >
        <UploadIcon className="size-6 text-muted-foreground" aria-hidden />
        <p className="text-sm">{pending ? 'Bezig met uploaden en uitlezen...' : 'Sleep een bon of factuur hierheen (pdf of foto, maximaal 20 MB).'}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" disabled={pending} onClick={() => fileInput.current?.click()}>Bestand kiezen</Button>
          <Button type="button" variant="outline" className="md:hidden" disabled={pending} onClick={() => cameraInput.current?.click()}><CameraIcon /> Foto maken</Button>
        </div>
        <input ref={fileInput} data-testid="upload-input" aria-label="Bestand uploaden" className="sr-only" type="file" accept="application/pdf,image/*" onChange={onPick} disabled={pending} />
        <input ref={cameraInput} data-testid="camera-input" aria-label="Foto maken" className="sr-only" type="file" accept="image/*" capture="environment" onChange={onPick} disabled={pending} tabIndex={-1} />
      </div>
      <FormError error={error} />
    </div>
  );
}
