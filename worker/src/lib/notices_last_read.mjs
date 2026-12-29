// When the City Record was last read from start to finish. The ingest writes this
// after a run that read both the new notices and the changed ones, so it moves even
// on a day the publisher adds nothing. Until the first such run, the newest row's
// write time is the best evidence of a read.

export const INGEST_LAST_SUCCESS_KEY = "ingest_last_success_at";
export const NOTICES_LAST_READ_SQL = `SELECT COALESCE(
  (SELECT v FROM ingest_state WHERE k = '${INGEST_LAST_SUCCESS_KEY}'),
  (SELECT MAX(ingested_at) FROM notices)
) AS as_of`;

export async function noticesLastReadAt(db) {
  return (await db.prepare(NOTICES_LAST_READ_SQL).first())?.as_of || null;
}
