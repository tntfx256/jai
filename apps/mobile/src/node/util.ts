/** The callback-last form only: the one the code uses. */
export const promisify =
  (fn: (...args: any[]) => void) =>
  (...args: unknown[]) =>
    new Promise((resolve, reject) =>
      fn(...args, (error: unknown, value: unknown) => (error ? reject(error) : resolve(value))),
    );
export default { promisify };
