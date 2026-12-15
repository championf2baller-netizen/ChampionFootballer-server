// Verbose diagnostic logging, off unless DEBUG_LOGS=1.
// Hot paths (cache, scheduler, trophy room, notifications) must use this
// instead of console.log so production logs stay quiet and cheap.
// console.warn / console.error are unaffected.
export const debugLog = (...args: unknown[]): void => {
  if (process.env.DEBUG_LOGS === '1') {
    console.log(...args);
  }
};
