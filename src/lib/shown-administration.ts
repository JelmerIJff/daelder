/**
 * The active administration belongs to the session, so all tabs share it. A page that is still open on another one must
 * not change anything there. The pages say in the document which administration they show (`shownAdministration`), the
 * browser sends that along with every server action (instrumentation-client.ts), and `requireActionCtx` compares.
 */
export const ADMINISTRATION_HEADER = 'x-shown-administration';

/** Attributes for the element around everything that is about one administration. */
export const shownAdministration = (id: string) => ({ 'data-shown-administration': id });

/** The init of a request of the browser, with the administration on screen when it is a server action. */
export function withShownAdministration(init: RequestInit | undefined, shown: string | undefined): RequestInit | undefined {
  if (!init?.headers || !shown) return init;
  const headers = new Headers(init.headers);
  if (!headers.has('next-action')) return init;
  headers.set(ADMINISTRATION_HEADER, shown);
  return { ...init, headers };
}
