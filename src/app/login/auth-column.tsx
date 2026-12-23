/**
 * The text column of the screens before the app. From tablet width it narrows with the window,
 * so that it stays left of the heron in AuthShell.
 */
export function AuthColumn({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col items-start text-lg leading-7 md:max-w-[min(27rem,max(16rem,calc(43vw-5rem)))]">{children}</div>;
}

/** The smaller page title of registration, consent and administration choice. */
export const AUTH_TITLE = 'mb-3 text-[2.75rem] leading-none tracking-[-0.025em] wrap-anywhere';
