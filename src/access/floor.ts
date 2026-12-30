// The history floor of a managed chat (docs/trd/access-requests.md#activation). `table` names session_message
// or its alias in the query.
export function aboveFloor(table: string): string {
  return `${table}.id > coalesce(
    (SELECT history_floor FROM access_chat WHERE access_chat.chat_id = ${table}.chat_id), 0)`
}
