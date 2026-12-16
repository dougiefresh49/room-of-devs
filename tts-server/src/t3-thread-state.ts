import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";

// T3 Code's local orchestration store. Its "Settle" button only reclassifies
// the thread (settledOverride) + stops any idle provider session — no signal
// reaches the Claude Code harness that we could hook, so the room reads the
// thread state straight from T3's projection tables (read-only).
// T3's v2 orchestration (2026-10) moved the store to statev2.sqlite: the
// Claude Code sessionId is a provider thread's nativeThreadRef.nativeId, and
// settledOverride lives in the v2 thread's payload_json. Threads migrated
// from v1 keep their old sessionId in provider_session_runtime, so both maps
// feed the join. The v1 file (state.sqlite) lingers stale after migration,
// so it is read only when no v2 store exists.
const T3_USERDATA = join(homedir(), ".t3", "userdata");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Both shapes expose s(sid, thread_id) and t(thread_id, project_id, title,
// settled, archived_at, deleted_at, updated_at, current_sid, relation) to the
// queries below. current_sid is the Claude session of the thread's active
// provider thread, relation its lineage relationshipToParent ("subagent" for a
// thread started by another thread); both v2 only, NULL when unknown.
const V2_CTE = `WITH s(sid, thread_id) AS (
  SELECT json_extract(payload_json,'$.nativeThreadRef.nativeId'), thread_id
  FROM orchestration_v2_projection_provider_threads WHERE thread_id IS NOT NULL
  UNION
  SELECT json_extract(resume_cursor_json,'$.resume'), thread_id FROM provider_session_runtime
), t(thread_id, project_id, title, settled, archived_at, deleted_at, updated_at, current_sid, relation) AS (
  SELECT th.thread_id, th.project_id, th.title, json_extract(th.payload_json,'$.settledOverride'),
    th.archived_at, th.deleted_at, th.updated_at,
    (SELECT json_extract(p.payload_json,'$.nativeThreadRef.nativeId')
     FROM orchestration_v2_projection_provider_threads p
     WHERE p.provider_thread_id = th.active_provider_thread_id),
    json_extract(th.payload_json,'$.lineage.relationshipToParent')
  FROM orchestration_v2_projection_threads th
)`;
const V1_CTE = `WITH s(sid, thread_id) AS (
  SELECT json_extract(resume_cursor_json,'$.resume'), thread_id FROM provider_session_runtime
), t(thread_id, project_id, title, settled, archived_at, deleted_at, updated_at, current_sid, relation) AS (
  SELECT thread_id, project_id, title, settled_override, archived_at, deleted_at, updated_at, NULL, NULL
  FROM projection_threads
)`;

/** A SQL string literal (T3 thread ids carry ':' and '%', so escape, don't filter). */
function sqlStr(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** The live T3 store and its CTE, re-checked per call (T3 can migrate under us). */
function t3Store(): { db: string; cte: string } | null {
  const v2 = join(T3_USERDATA, "statev2.sqlite");
  if (existsSync(v2)) return { db: v2, cte: V2_CTE };
  const v1 = join(T3_USERDATA, "state.sqlite");
  if (existsSync(v1)) return { db: v1, cte: V1_CTE };
  return null;
}

function queryT3(
  db: string,
  sql: string,
  extra: string[] = [],
  maxBuffer = 1024 * 1024,
): string[] | null {
  const r = spawnSync("sqlite3", [...extra, `file:${db}?mode=ro`, sql], {
    encoding: "utf-8",
    timeout: 3000,
    maxBuffer,
  });
  if (r.status !== 0) return null;
  return r.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Resolve a Claude Code session to its one active T3 thread. T3 may retain
 * multiple historical runtime rows for a resume cursor, so settled/archived/
 * deleted threads are excluded and ambiguous active matches fail closed.
 */
export function t3ThreadIdForSession(sessionId: string): string | null {
  const store = t3Store();
  if (!UUID_RE.test(sessionId) || !store) return null;
  const sql = `${store.cte}
SELECT DISTINCT s.thread_id
FROM s JOIN t ON t.thread_id = s.thread_id
WHERE s.sid='${sessionId}'
  AND t.deleted_at IS NULL
  AND t.archived_at IS NULL
  AND t.settled IS NOT 'settled'
LIMIT 2;`;
  try {
    const ids = queryT3(store.db, sql);
    return ids?.length === 1 ? ids[0]! : null;
  } catch {
    return null;
  }
}

/**
 * True when the session belongs to a T3 thread that another thread started as
 * its subagent, whatever the thread's status: a settled subagent is still not
 * a session of its own (#167). Every thread the session maps to must be a
 * subagent, so a top-level thread sharing a resume cursor keeps its card.
 * Best-effort: unknown is false.
 */
export function isT3SubagentSession(sessionId: string): boolean {
  const store = t3Store();
  if (!UUID_RE.test(sessionId) || !store) return false;
  const sql = `${store.cte}
SELECT COUNT(*) FROM s JOIN t ON t.thread_id = s.thread_id
WHERE s.sid='${sessionId}'
HAVING SUM(t.relation = 'subagent') > 0 AND SUM(t.relation IS NOT 'subagent') = 0;`;
  try {
    return (queryT3(store.db, sql) ?? []).length > 0;
  } catch {
    return false;
  }
}

/** The T3 thread behind a done (settled/archived/deleted) session. */
export interface T3DoneThread {
  threadId: string;
  title: string;
}

/**
 * Of the given Claude sessionIds, the ones whose T3 thread the owner is done
 * with (explicitly settled, archived, or deleted), each with that thread's id
 * and title (the most recently updated thread when a session has several). Sessions with
 * no T3 thread row are NOT returned — absence means unknown, not done.
 * Best-effort: any sqlite failure returns an empty map (the inactivity TTL
 * still governs).
 */
export function t3DoneSessionIds(sessionIds: string[]): Map<string, T3DoneThread> {
  const done = new Map<string, T3DoneThread>();
  const ids = sessionIds.filter((s) => UUID_RE.test(s));
  const store = t3Store();
  if (ids.length === 0 || !store) return done;
  const inList = ids.map((s) => `'${s}'`).join(",");
  const sql = `${store.cte}
SELECT s.sid, json_object('updatedAt', MAX(t.updated_at), 'threadId', t.thread_id, 'title', t.title)
FROM s JOIN t ON t.thread_id = s.thread_id
WHERE s.sid IN (${inList})
GROUP BY 1
HAVING SUM(CASE WHEN t.settled='settled'
                  OR t.archived_at IS NOT NULL
                  OR t.deleted_at IS NOT NULL THEN 0 ELSE 1 END) = 0;`;
  try {
    for (const line of queryT3(store.db, sql, ["-separator", "\t"]) ?? []) {
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      try {
        const row = JSON.parse(line.slice(tab + 1)) as T3DoneThread;
        if (row.threadId)
          done.set(line.slice(0, tab), { threadId: row.threadId, title: row.title ?? "" });
      } catch {
        /* skip malformed row */
      }
    }
  } catch {
    /* best-effort */
  }
  return done;
}

/**
 * Of the given T3 thread ids, the ones that exist and are active again (not
 * settled, archived or deleted): an unsettle. Each maps to the Claude session
 * now driving the thread, or null when T3 doesn't say. Positive evidence
 * only: a missing row or a sqlite failure leaves the thread out.
 */
export function t3ActiveThreads(threadIds: string[]): Map<string, string | null> {
  const active = new Map<string, string | null>();
  const store = t3Store();
  if (threadIds.length === 0 || !store) return active;
  const sql = `${store.cte}
SELECT thread_id, COALESCE(current_sid, '') FROM t
WHERE thread_id IN (${threadIds.map(sqlStr).join(",")})
  AND deleted_at IS NULL
  AND archived_at IS NULL
  AND settled IS NOT 'settled';`;
  try {
    for (const line of queryT3(store.db, sql, ["-separator", "\t"]) ?? []) {
      const tab = line.lastIndexOf("\t");
      if (tab < 0) {
        active.set(line, null);
        continue;
      }
      active.set(line.slice(0, tab), line.slice(tab + 1) || null);
    }
  } catch {
    /* best-effort */
  }
  return active;
}

/**
 * Every T3 thread the owner hasn't settled, archived or deleted, keyed by the
 * Claude session driving it now (#189): T3's own settled state, not an idle
 * TTL, decides whether such a thread is on Active. Top-level Claude threads
 * only; a subagent thread is its parent's work (#167). Empty on a Mac without
 * T3. Null when T3 is installed but its v2 store can't be read, so callers
 * fall back to the inactivity TTL and hold off on anything they can't undo.
 */
export function t3UnsettledSessions(): Map<string, T3DoneThread> | null {
  const store = t3Store();
  if (!store || store.cte !== V2_CTE) return existsSync(T3_USERDATA) ? null : new Map();
  const sql = `SELECT json_extract(p.payload_json,'$.nativeThreadRef.nativeId'),
  json_object('threadId', th.thread_id, 'title', th.title)
FROM orchestration_v2_projection_threads th
JOIN orchestration_v2_projection_provider_threads p
  ON p.provider_thread_id = th.active_provider_thread_id
WHERE p.driver = 'claudeAgent'
  AND th.deleted_at IS NULL
  AND th.archived_at IS NULL
  AND json_extract(th.payload_json,'$.settledOverride') IS NOT 'settled'
  AND json_extract(th.payload_json,'$.lineage.relationshipToParent') IS NOT 'subagent';`;
  try {
    const lines = queryT3(store.db, sql, ["-separator", "\t"]);
    if (!lines) return null;
    const out = new Map<string, T3DoneThread>();
    for (const line of lines) {
      const tab = line.indexOf("\t");
      const sid = tab < 0 ? "" : line.slice(0, tab);
      if (!UUID_RE.test(sid)) continue;
      try {
        const row = JSON.parse(line.slice(tab + 1)) as T3DoneThread;
        if (row.threadId) out.set(sid, { threadId: row.threadId, title: row.title ?? "" });
      } catch {
        /* skip malformed row */
      }
    }
    return out;
  } catch {
    return null;
  }
}

export interface T3ThreadLabel {
  title: string;
  project: string;
  /** The T3 project's workspace root (repo checkout), when T3 recorded one. */
  root?: string | null;
  /** True for a thread another thread started as its subagent (#167). */
  subagent?: boolean;
}

const LABEL_TTL_MS = 15_000;

interface BatchCache<V> {
  key: string;
  at: number;
  rows: Map<string, V>;
}

/**
 * One sqlite query per batch of sessionIds, cached briefly: snapshot builds
 * call these on every state change. A lookup for a subset of the cached batch
 * (voice resolution at speak time) is answered from it instead of evicting it.
 */
function cachedBatch<V>(
  cache: { current: BatchCache<V> | null },
  sessionIds: string[],
  fetch: (ids: string[]) => Map<string, V>,
): Map<string, V> {
  const ids = sessionIds.filter((s) => UUID_RE.test(s)).sort();
  // Nothing to look up (a CLI session's voice resolution): answer without
  // touching the cache, so the snapshot's batch survives for the next build.
  if (ids.length === 0) return new Map();
  const key = ids.join(",");
  const hit = cache.current;
  if (hit && Date.now() - hit.at < LABEL_TTL_MS) {
    if (hit.key === key) return hit.rows;
    const cached = new Set(hit.key.split(","));
    if (ids.every((id) => cached.has(id))) {
      const subset = new Map<string, V>();
      for (const id of ids) {
        const row = hit.rows.get(id);
        if (row) subset.set(id, row);
      }
      return subset;
    }
  }
  const rows = fetch(ids);
  cache.current = { key, at: Date.now(), rows };
  return rows;
}

/** sid -> parsed JSON row, from `SELECT sid, json_object(...)` output. */
function queryRows<V>(sql: string, keep: (row: V) => boolean): Map<string, V> {
  const out = new Map<string, V>();
  const store = t3Store();
  if (!store) return out;
  try {
    for (const line of queryT3(store.db, `${store.cte}\n${sql}`, ["-separator", "\t"]) ?? []) {
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      try {
        const row = JSON.parse(line.slice(tab + 1)) as V;
        if (keep(row)) out.set(line.slice(0, tab), row);
      } catch {
        /* skip malformed row */
      }
    }
  } catch {
    /* best-effort */
  }
  return out;
}

const labelCache: { current: BatchCache<T3ThreadLabel> | null } = { current: null };

/**
 * Thread and project titles for the given Claude sessionIds' active T3
 * threads, for display. Sessions with zero or several active threads are
 * omitted. On a failure tiles fall back to the session name.
 */
export function t3ThreadLabels(sessionIds: string[]): Map<string, T3ThreadLabel> {
  return cachedBatch(labelCache, sessionIds, (ids) =>
    queryRows<T3ThreadLabel>(
      `SELECT s.sid,
  json_object('title', t.title, 'project', p.title, 'root', p.workspace_root,
    'subagent', json(CASE WHEN t.relation = 'subagent' THEN 'true' ELSE 'false' END))
FROM s
JOIN t ON t.thread_id = s.thread_id
JOIN projection_projects p ON p.project_id = t.project_id
WHERE s.sid IN (${ids.map(sqlStr).join(",")})
  AND t.deleted_at IS NULL
  AND t.archived_at IS NULL
  AND t.settled IS NOT 'settled'
GROUP BY 1
HAVING COUNT(DISTINCT t.thread_id) = 1;`,
      (row) => !!row.title,
    ),
  );
}

/** A T3 thread's project, whatever the thread's state. */
export interface T3ThreadProject {
  project: string;
  /** The T3 project's workspace root (repo checkout), when T3 recorded one. */
  root?: string | null;
}

const projectCache: { current: BatchCache<T3ThreadProject> | null } = { current: null };

/**
 * The T3 project of each given Claude sessionId's thread, whatever the
 * thread's state (settled, archived, even deleted: the project row outlives
 * it): a card keeps its project after its thread settles, its worktree is
 * removed and the daemon restarts (#168). The most recently updated thread
 * wins when a session has several. Sessions with no T3 thread row are omitted.
 */
export function t3ThreadProjects(sessionIds: string[]): Map<string, T3ThreadProject> {
  return cachedBatch(projectCache, sessionIds, (ids) =>
    queryRows<T3ThreadProject>(
      `SELECT s.sid,
  json_object('updatedAt', MAX(t.updated_at), 'project', p.title, 'root', p.workspace_root)
FROM s
JOIN t ON t.thread_id = s.thread_id
JOIN projection_projects p ON p.project_id = t.project_id
WHERE s.sid IN (${ids.map(sqlStr).join(",")})
GROUP BY 1;`,
      (row) => !!row.project || !!row.root,
    ),
  );
}

/**
 * The newest finished assistant message's text in a T3 thread, read from
 * T3's v2 message projection (#166: a settled card plays it on tap). Blank
 * rows are skipped here, not in SQL, so any Unicode whitespace counts. Null
 * when the thread has none, the store predates v2, or sqlite fails.
 */
export function t3LastAssistantText(threadId: string): string | null {
  const store = t3Store();
  if (!store || store.cte !== V2_CTE) return null;
  const sql = `SELECT json_object('text', json_extract(payload_json,'$.text'))
FROM orchestration_v2_projection_messages
WHERE thread_id = ${sqlStr(threadId)} AND role = 'assistant' AND streaming = 0
ORDER BY created_at DESC, message_id DESC LIMIT 20;`;
  try {
    for (const line of queryT3(store.db, sql) ?? []) {
      const text = (JSON.parse(line) as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) return text;
    }
  } catch {
    /* fall through */
  }
  return null;
}

/** One timeline row of a T3 thread, from T3's v2 turn-item projection. */
export interface T3TurnItem {
  type: "user_message" | "assistant_message" | "reasoning" | "error";
  /** Message or reasoning text; the failure message for an error row. */
  text: string;
  at: string | null;
  /** Item status: "completed", "running" (still streaming), "failed". */
  status: string | null;
  /** user_message only: "user", or "agent" for text T3 or a tool wrote. */
  createdBy: string | null;
  /** user_message only: web, mobile, mcp, server, provider. */
  source: string | null;
}

/**
 * A T3 thread's timeline (owner messages, reasoning, agent messages, provider
 * errors) from the start of the `turns`-th newest owner turn, in T3's own
 * order. Windowed by turns, not rows: Antigravity writes one agent message
 * per step, so a row window showed less than one turn (#224). Texts are
 * capped in SQL and rows at `maxRows` (newest kept) so the read stays inside
 * its buffer. Null when the store predates v2 or sqlite fails.
 */
export function t3TurnItems(
  threadId: string,
  turns: number,
  maxChars: number,
  maxRows: number,
): T3TurnItem[] | null {
  const store = t3Store();
  if (!store || store.cte !== V2_CTE) return null;
  const tid = sqlStr(threadId);
  const chars = Math.max(1, Math.floor(maxChars));
  const sql = `WITH cut AS (
  SELECT ordinal FROM orchestration_v2_projection_turn_items
  WHERE thread_id = ${tid} AND type = 'user_message'
    AND (COALESCE(json_extract(payload_json,'$.createdBy'), 'user') = 'user'
      OR json_extract(payload_json,'$.creationSource') = 'mcp')
  ORDER BY ordinal DESC LIMIT 1 OFFSET ${Math.max(0, Math.floor(turns) - 1)}
)
SELECT json_object('type', type,
  'text', substr(COALESCE(json_extract(payload_json,'$.text'), json_extract(payload_json,'$.failure.message'), ''), 1, ${chars}),
  'at', COALESCE(json_extract(payload_json,'$.startedAt'), updated_at),
  'status', status,
  'createdBy', json_extract(payload_json,'$.createdBy'),
  'source', json_extract(payload_json,'$.creationSource'))
FROM orchestration_v2_projection_turn_items
WHERE thread_id = ${tid}
  AND type IN ('user_message','assistant_message','reasoning','error')
  AND ordinal >= COALESCE((SELECT ordinal FROM cut), 0)
ORDER BY ordinal DESC LIMIT ${Math.max(1, Math.floor(maxRows))};`;
  const lines = queryT3(store.db, sql, [], 32 * 1024 * 1024);
  if (!lines) return null;
  const out: T3TurnItem[] = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as T3TurnItem;
      if (typeof row.text === "string" && row.text.trim()) out.push(row);
    } catch {
      /* skip malformed row */
    }
  }
  return out.reverse();
}

/** Where a T3 thread's newest turn stands, for the provider turn watcher (#224). */
export interface T3TurnHead {
  /** Ordinal of the newest owner message (turn * 1e6 + step), 0 when none. */
  ownerOrdinal: number;
  /** Ordinal of the newest completed agent message, 0 when none. */
  agentOrdinal: number;
  /** That message's text (capped), "" when none. */
  agentText: string;
  /** Messages or reasoning in the newest turn T3 still marks running. Tools
   *  and todo lists are left out: T3 leaves some of those running for good. */
  running: number;
}

/**
 * One batched read: each thread's newest owner message and newest completed
 * agent message. Owner means the owner typed it (or a delegate brief over
 * MCP), the same rule as t3TurnItems. Null when sqlite fails or the store
 * predates v2, so the watcher skips the tick instead of reseeding.
 */
export function t3TurnHeads(threadIds: string[], maxChars: number): Map<string, T3TurnHead> | null {
  const out = new Map<string, T3TurnHead>();
  if (threadIds.length === 0) return out;
  const store = t3Store();
  if (!store || store.cte !== V2_CTE) return null;
  const T = "orchestration_v2_projection_turn_items";
  const chars = Math.max(1, Math.floor(maxChars));
  const sql = `WITH ids(tid) AS (VALUES ${threadIds.map((id) => `(${sqlStr(id)})`).join(",")}),
heads AS (
  SELECT tid,
    (SELECT MAX(ordinal) FROM ${T} WHERE thread_id = tid AND type = 'user_message'
      AND (COALESCE(json_extract(payload_json,'$.createdBy'), 'user') = 'user'
        OR json_extract(payload_json,'$.creationSource') = 'mcp')) AS owner,
    (SELECT MAX(ordinal) FROM ${T} WHERE thread_id = tid AND type = 'assistant_message'
      AND status = 'completed') AS agent,
    (SELECT COUNT(*) FROM ${T} WHERE thread_id = tid AND status = 'running'
      AND type IN ('assistant_message','reasoning')
      AND ordinal >= (SELECT MAX(ordinal) / 1000000 * 1000000 FROM ${T} WHERE thread_id = tid)) AS running
  FROM ids
)
SELECT json_object('threadId', tid, 'ownerOrdinal', COALESCE(owner, 0), 'agentOrdinal', COALESCE(agent, 0),
  'running', running,
  'agentText', COALESCE((SELECT substr(json_extract(payload_json,'$.text'), 1, ${chars}) FROM ${T}
    WHERE thread_id = tid AND ordinal = agent AND type = 'assistant_message' LIMIT 1), ''))
FROM heads;`;
  const lines = queryT3(store.db, sql, [], 8 * 1024 * 1024);
  if (!lines) return null;
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as T3TurnHead & { threadId: string };
      out.set(row.threadId, {
        ownerOrdinal: Number(row.ownerOrdinal) || 0,
        agentOrdinal: Number(row.agentOrdinal) || 0,
        agentText: typeof row.agentText === "string" ? row.agentText : "",
        running: Number(row.running) || 0,
      });
    } catch {
      /* skip malformed row */
    }
  }
  return out;
}

/** One turn item after a live tailer's cursor (#224). */
export interface T3LiveItem {
  ordinal: number;
  type: string;
  status: string;
  /** Message or reasoning text, capped; "" for other items. */
  text: string;
  /** A tool's name or T3's title for it ("Ran command"); null otherwise. */
  label: string | null;
  createdBy: string | null;
  source: string | null;
  at: string | null;
}

/**
 * Turn items newer than `afterOrdinal`, oldest first, at most `limit`. With
 * `afterOrdinal` < 0 it returns only the newest item, so a new tailer can start
 * from the end. Null when sqlite fails or the store predates v2.
 */
export function t3TurnItemsAfter(
  threadId: string,
  afterOrdinal: number,
  maxChars: number,
  limit: number,
): T3LiveItem[] | null {
  const store = t3Store();
  if (!store || store.cte !== V2_CTE) return null;
  const chars = Math.max(1, Math.floor(maxChars));
  const where = afterOrdinal < 0 ? "" : `AND ordinal > ${Math.floor(afterOrdinal)}`;
  const order = afterOrdinal < 0 ? "DESC LIMIT 1" : `ASC LIMIT ${Math.max(1, Math.floor(limit))}`;
  const sql = `SELECT json_object('ordinal', ordinal, 'type', type, 'status', status,
  'text', substr(COALESCE(json_extract(payload_json,'$.text'), ''), 1, ${chars}),
  'label', COALESCE(json_extract(payload_json,'$.toolName'), json_extract(payload_json,'$.title')),
  'createdBy', json_extract(payload_json,'$.createdBy'),
  'source', json_extract(payload_json,'$.creationSource'),
  'at', COALESCE(json_extract(payload_json,'$.startedAt'), updated_at))
FROM orchestration_v2_projection_turn_items
WHERE thread_id = ${sqlStr(threadId)} ${where}
ORDER BY ordinal ${order};`;
  const lines = queryT3(store.db, sql, [], 8 * 1024 * 1024);
  if (!lines) return null;
  const out: T3LiveItem[] = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as T3LiveItem;
      if (Number.isFinite(row.ordinal)) out.push(row);
    } catch {
      /* skip malformed row */
    }
  }
  return out;
}

/** A T3 thread run by a provider other than Claude (codex, antigravity, cursor). */
export interface T3ProviderThread {
  threadId: string;
  title: string;
  /** T3's provider driver id, e.g. "codex" or "antigravity". */
  driver: string;
  /** True while T3 reports the provider thread as running a turn. */
  active: boolean;
  updatedAt: string | null;
  project: string | null;
  root: string | null;
  /** Claude sessions this thread ran before a provider switch (#192). */
  claudeSids: string[];
  /** A delegate_task child run: its parent reports it, so it stays silent (#224). */
  delegated: boolean;
}

/**
 * Every top-level T3 thread on a non-Claude provider that the owner hasn't
 * settled, archived or deleted. Claude threads get their cards from hooks;
 * these fire none, so the room reads them straight from T3's store. Null
 * without a v2 store or when the read fails, so the caller keeps what it had
 * instead of dropping (or reaping) every card.
 */
export function t3ProviderThreads(): T3ProviderThread[] | null {
  const store = t3Store();
  // No v2 store reads as a failed read, never as "every thread is gone".
  if (!store || store.cte !== V2_CTE) return null;
  const sql = `SELECT json_object('threadId', th.thread_id, 'title', th.title, 'driver', p.driver,
  'active', json(CASE WHEN json_extract(p.payload_json,'$.status') IN ('active','running') THEN 'true' ELSE 'false' END),
  'updatedAt', th.updated_at, 'project', pr.title, 'root', pr.workspace_root,
  'delegated', json(CASE WHEN json_type(th.payload_json,'$.delegatedFrom') = 'object' THEN 'true' ELSE 'false' END),
  'claudeSids', json((SELECT json_group_array(sid) FROM (
    SELECT json_extract(c.payload_json,'$.nativeThreadRef.nativeId') AS sid
    FROM orchestration_v2_projection_provider_threads c
    WHERE c.thread_id = th.thread_id AND c.driver = 'claudeAgent'
    UNION
    SELECT json_extract(r.resume_cursor_json,'$.resume') FROM provider_session_runtime r
    WHERE r.thread_id = th.thread_id))))
FROM orchestration_v2_projection_threads th
JOIN orchestration_v2_projection_provider_threads p
  ON p.provider_thread_id = th.active_provider_thread_id
LEFT JOIN projection_projects pr ON pr.project_id = th.project_id
WHERE p.driver IS NOT 'claudeAgent'
  AND th.deleted_at IS NULL
  AND th.archived_at IS NULL
  AND json_extract(th.payload_json,'$.settledOverride') IS NOT 'settled'
  AND json_extract(th.payload_json,'$.lineage.relationshipToParent') IS NOT 'subagent';`;
  const out: T3ProviderThread[] = [];
  try {
    const lines = queryT3(store.db, sql);
    if (!lines) return null;
    for (const line of lines) {
      try {
        const row = JSON.parse(line) as T3ProviderThread;
        if (row.threadId && row.driver) out.push(row);
      } catch {
        /* skip malformed row */
      }
    }
  } catch {
    return null;
  }
  return out;
}
