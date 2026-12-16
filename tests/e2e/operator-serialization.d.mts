export function withTestOperatorLock<T>(
  origin: string,
  password: string,
  operation: () => Promise<T>,
): Promise<T>;
