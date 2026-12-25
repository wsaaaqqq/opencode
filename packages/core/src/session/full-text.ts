export * as SessionFullText from "./full-text.js"

import { and, eq, inArray, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { SessionMessageTable, SessionPartTable, SessionTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]
type SessionRow = typeof SessionTable.$inferSelect

/** `fullTextSearchModel` values accepted by `GET /api/session` and `SessionStore.list`. */
export type Model = "on" | "off"

export interface Filter {
  readonly include: ReadonlyArray<string>
  readonly exclude: ReadonlyArray<string>
}

/** Whitespace-separated terms all have to match; `!term` excludes matches, as oos does. */
export function parse(input: string): Filter {
  const include: string[] = []
  const exclude: string[] = []
  for (const part of input.trim().split(/\s+/u)) {
    if (!part) continue
    if ((part.startsWith("!") || part.startsWith("！")) && Array.from(part).length > 1) {
      exclude.push(part.slice(1).toLowerCase())
    } else {
      include.push(part.toLowerCase())
    }
  }
  return { include, exclude }
}

interface CacheEntry {
  readonly updatedAt: number
  readonly haystack: string
}

type Cache = Map<string, CacheEntry>

/** One message-text cache per database connection; tests and server processes never share one. */
const caches = new WeakMap<object, Cache>()

function cacheFor(db: DatabaseService): Cache {
  let cache = caches.get(db)
  if (!cache) {
    cache = new Map()
    caches.set(db, cache)
  }
  return cache
}

const CHUNK = 200

/**
 * Filters sessions by their metadata and message text. The first request reads every session's
 * user and assistant text; later requests only re-read sessions whose `time_updated` changed.
 */
export const filter = Effect.fn("SessionFullText.filter")(function* (
  db: DatabaseService,
  sessions: ReadonlyArray<SessionRow>,
  query: string,
) {
  const parsed = parse(query)
  if (parsed.include.length === 0 && parsed.exclude.length === 0) return sessions.slice()
  const cache = cacheFor(db)
  const dirty = sessions.filter((session) => cache.get(session.id)?.updatedAt !== session.time_updated)
  if (dirty.length > 0) yield* refresh(db, cache, dirty)
  return sessions.filter((session) => {
    const haystack = cache.get(session.id)?.haystack ?? metadataHaystack(session)
    for (const term of parsed.include) if (!haystack.includes(term)) return false
    for (const term of parsed.exclude) if (haystack.includes(term)) return false
    return true
  })
})

const refresh = (
  db: DatabaseService,
  cache: Cache,
  sessions: ReadonlyArray<SessionRow>,
): Effect.Effect<void> =>
  Effect.forEach(
    Array.from({ length: Math.ceil(sessions.length / CHUNK) }, (_, index) =>
      sessions.slice(index * CHUNK, (index + 1) * CHUNK),
    ),
    (chunk) =>
      Effect.gen(function* () {
        const ids = chunk.map((session) => session.id)
        const users = yield* db
          .select({
            sessionID: SessionMessageTable.session_id,
            text: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.text')`,
          })
          .from(SessionMessageTable)
          .where(
            and(
              inArray(SessionMessageTable.session_id, ids),
              eq(SessionMessageTable.type, "user"),
              sql`json_valid(${SessionMessageTable.data})`,
            ),
          )
          .all()
          .pipe(Effect.orDie)
        const parts = yield* db
          .select({
            sessionID: SessionPartTable.session_id,
            text: sql<string | null>`json_extract(${SessionPartTable.data}, '$.text')`,
          })
          .from(SessionPartTable)
          .where(
            and(
              inArray(SessionPartTable.session_id, ids),
              eq(SessionPartTable.type, "text"),
              sql`json_valid(${SessionPartTable.data})`,
            ),
          )
          .all()
          .pipe(Effect.orDie)
        const inline = yield* db
          .all<{ session_id: string; text: string | null }>(sql`
            SELECT m.session_id AS session_id, json_extract(item.value, '$.text') AS text
            FROM (
              SELECT id, session_id, data FROM session_message
              WHERE type = 'assistant'
                AND session_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
                AND json_valid(data)
                AND json_type(data) = 'object'
            ) AS m, json_each(m.data, '$.content') AS item
            WHERE json_extract(item.value, '$.type') = 'text'
          `)
          .pipe(Effect.orDie)
        const texts = new Map<string, string[]>()
        const add = (sessionID: string, text: string | null | undefined) => {
          if (!text || !text.trim()) return
          const list = texts.get(sessionID)
          if (list) list.push(text)
          else texts.set(sessionID, [text])
        }
        for (const row of users) add(row.sessionID, row.text)
        for (const row of parts) add(row.sessionID, row.text)
        for (const row of inline) add(row.session_id, row.text)
        for (const session of chunk) {
          const messages = (texts.get(session.id) ?? []).join("\n").toLowerCase()
          cache.set(session.id, {
            updatedAt: session.time_updated,
            haystack: `${metadataHaystack(session)}\n${messages}`,
          })
        }
      }),
    { discard: true },
  )

function metadataHaystack(session: SessionRow): string {
  return [
    session.id,
    session.title ?? "",
    session.slug,
    session.directory,
    ...projectPathVariants(session.directory),
    modelSearchText(session.model),
    session.agent ?? "",
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase()
}

/** The path the way oos shows it on WSL (`/mnt/c/...` → `C:\...`), while keeping the raw path too. */
function projectPathVariants(directory: string): string[] {
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(directory)
  if (!match) return []
  const drive = match[1].toUpperCase()
  const rest = match[2] ?? ""
  return [`${drive}:\\${rest.replaceAll("/", "\\")}`, `${drive}:/${rest}`]
}

function modelSearchText(model: SessionRow["model"]): string {
  if (!model) return ""
  const id = model.id ?? ""
  const base =
    model.providerID && model.providerID.toLowerCase() !== id.toLowerCase()
      ? `${model.providerID}/${id}`
      : id
  return model.variant ? `${base}#${model.variant}` : base
}
