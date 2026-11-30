/**
 * MySQL 的 LIMIT/OFFSET 不接受 mysql2.execute 的数值占位符，会报
 * ER_WRONG_ARGUMENTS(1210) “Incorrect arguments to mysqld_stmt_execute”。
 * 参数先强制取整并夹到安全范围，再内联进 SQL。
 */
export function mysqlPageClause(
  limitValue: unknown,
  offsetValue: unknown,
  maxLimit = 20000,
): string {
  const safeMax = Number.isFinite(Number(maxLimit)) && Number(maxLimit) >= 1
    ? Math.floor(Number(maxLimit))
    : 20000;
  const rawLimit = Number(limitValue);
  const rawOffset = Number(offsetValue);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.min(safeMax, Math.floor(rawLimit))
    : safeMax;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawOffset))
    : 0;
  return `LIMIT ${limit} OFFSET ${offset}`;
}
