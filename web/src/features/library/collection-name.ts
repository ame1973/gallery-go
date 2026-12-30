export function collectionName(input: string) {
  const trimmed = input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  const invalid = !trimmed || [...trimmed].length > 100 || /[\p{Cc}\p{Cs}]/u.test(trimmed);
  return { trimmed, invalid };
}
