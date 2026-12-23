import * as React from 'react';
import { cn } from 'cn';

/** A native select in the style of Input; works with getByLabel and needs no popup. */
function NativeSelect({ className, children, ...props }: React.ComponentProps<'select'>) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        'h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 py-1 text-base transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 md:text-sm dark:bg-input/30 dark:[&>option]:bg-background',
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
}

export { NativeSelect };
