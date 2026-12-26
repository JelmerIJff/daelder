/**
 * The active administration belongs to the session, so all tabs share it. A tab that is still open on another one must
 * not change anything there, and must not show a page of the one under the menu of the other: Next.js keeps the layout
 * when somebody clicks on. So the layout says in the document which administration it shows (`shownAdministration`), the
 * browser sends that along with every page and server action it asks for (instrumentation-client.ts), and
 * `requireSessionCtx` and `requireActionCtx` compare.
 */
export const ADMINISTRATION_HEADER = 'x-shown-administration';

/** Attributes for the element around everything that is about one administration. */
export const shownAdministration = (id: string) => ({ 'data-shown-administration': id });

/** The init of a request of the browser, with the administration on screen when Next.js asks for a page or a server action. */
export function withShownAdministration(init: RequestInit | undefined, shown: string | undefined): RequestInit | undefined {
  if (!init?.headers || !shown) return init;
  const headers = new Headers(init.headers);
  if (!headers.has('next-action') && !headers.has('rsc')) return init;
  headers.set(ADMINISTRATION_HEADER, shown);
  return { ...init, headers };
}
