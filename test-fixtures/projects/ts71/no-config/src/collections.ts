const cache = new Map<string, number[]>();

export const bucket = cache.getOrInsert("k", []);
export const lastPositive = [1, -2, 3].findLast((n) => n > 0);
