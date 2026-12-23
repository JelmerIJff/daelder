// Vite (Vitest) loads `?raw` imports as text: the bank test files in tests/fixtures/bank.
declare module '*?raw' {
  const text: string;
  export default text;
}
