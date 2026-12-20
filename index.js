/**
 * Host half of `@sh-lsy/dsh-session-delete`.
 *
 * Permanently removes one stored Session and the artifacts it owns. The Web
 * half calls two owner-only routes; nothing here is exposed to a non-owner
 * Peer and nothing is registered as a model-facing tool, because deletion is
 * irreversible and belongs to the user alone.
 *
 * Removal order is chosen so every irreversible step happens once and every
 * later step is idempotent:
 *   1. guards (format, backend) — a Session opened this run is deletable too,
 *   2. stop planned work, then archive — the archive set is what the worktree
 *      reclamation reads to stop counting this Session as a referrer, and the
 *      archive gate blocks any new turn,
 *   3. for a live Session, wait for its in-flight turn to finish and flush so
 *      nothing recreates the directory after it is removed,
 *   4. wait for the worktree reclamation to settle,
 *   5. delete the Session directory (all generations),
 *   6. delete spill output and the projection-cache document,
 *   7. drop Workspace accounting, the pin, and the archive entry.
 *
 * @module @sh-lsy/dsh-session-delete
 */
import { createHash } from 'node:crypto'
import { lstat, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { mountUndo, resolveUndoConfig, undoDefaults } from './undo-host.js'

/** Cordis plugin name. */
export const name = 'session-delete'

/** Required services; optional ones are read with `ctx.get()`. */
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry', 'subprocess', 'sessionQuery']

const INSPECT_PATH = '/session-delete/inspect'
const DELETE_PATH = '/session-delete/delete'
const BATCH_INSPECT_PATH = '/session-delete/batch-inspect'
const BATCH_DELETE_PATH = '/session-delete/batch-delete'
const MAX_BODY_BYTES = 64 * 1024
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/u
const SPILL_ROOT = /^dsh-spill-[A-Za-z0-9]{6}$/u
const PROJECTION_CACHE_DOMAIN = 'session_projcache'
const PROJECTION_CACHE_TABLE = 'sessions'

/** Defaults for the row's `config`; every field is overridable from `cordis.patch.yml`. */
export function defaultConfig() {
  return {
    requireTitleConfirmation: false,
    deleteSpillArtifacts: true,
    worktreeTimeoutMs: 20_000,
    stopSettleMs: 8_000,
    spillRoots: [],
    ...undoDefaults(),
  }
}

/**
 * Validate the Loader-supplied config.
 * @param raw - the row's `config` object, or undefined.
 * @returns a complete resolved config.
 */
export function resolveConfig(raw) {
  const base = defaultConfig()
  if (raw === undefined || raw === null) return base
  if (typeof raw !== 'object') throw new TypeError('session-delete: config must be an object')
  const duration = (key) => {
    const value = raw[key] ?? base[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`session-delete: config.${key} must be a non-negative number`)
    }
    return value
  }
  const spillRoots = raw.spillRoots ?? base.spillRoots
  if (!Array.isArray(spillRoots) || spillRoots.some(root => typeof root !== 'string' || root === '')) {
    throw new TypeError('session-delete: config.spillRoots must be an array of non-empty strings')
  }
  const flag = (key) => {
    const value = raw[key] ?? base[key]
    if (typeof value !== 'boolean') throw new TypeError(`session-delete: config.${key} must be a boolean`)
    return value
  }
  return {
    requireTitleConfirmation: flag('requireTitleConfirmation'),
    deleteSpillArtifacts: flag('deleteSpillArtifacts'),
    worktreeTimeoutMs: duration('worktreeTimeoutMs'),
    stopSettleMs: duration('stopSettleMs'),
    spillRoots: [...spillRoots],
    ...resolveUndoConfig(raw),
  }
}

/**
 * Mount the owner-only routes: single inspect/delete and batch inspect/delete.
 * @param ctx - Host context carrying `webServer`, `sessionPersistence`, and `workspaceRegistry`.
 * @param rawConfig - the row's config object.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const route = (path, run, batch = false) => ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path,
    auth: 'required',
    handler: (req, res, peer) => (batch ? serveBatch : serve)(req, res, peer, run),
  }), `session-delete: POST ${path}`)
  // Per-apply undo handle: a module global would let concurrent instances
  // (isolate groups / double mounts) forget each other's snapshots, and one
  // instance's unload would null another instance's handle.
  const undo = mountUndo(ctx, config)
  route(INSPECT_PATH, body => inspectSession(ctx, config, body.sessionId))
  route(DELETE_PATH, body => deleteSession(ctx, config, body, undo))
  route(BATCH_INSPECT_PATH, body => batchInspect(ctx, config, body.workspaceId), true)
  route(BATCH_DELETE_PATH, body => batchDelete(ctx, config, body, undo), true)
}

/**
 * Owner gate, method gate, and bounded JSON parse shared by every route.
 * @returns the parsed body, or undefined when a failure response was already sent.
 */
async function admitJson(req, res, peer) {
  if (peer?.principal?.kind !== 'owner') {
    sendJson(res, 403, { ok: false, code: 'forbidden', message: 'owner access required' })
    return undefined
  }
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST')
    sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'POST required' })
    return undefined
  }
  try {
    return await readJson(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'bad-request', message: messageOf(error) })
    return undefined
  }
}

/** Answer one single-session route, validating the named sessionId. */
async function serve(req, res, peer, run) {
  const body = await admitJson(req, res, peer)
  if (body === undefined) return
  if (typeof body.sessionId !== 'string' || !SESSION_ID.test(body.sessionId)) {
    sendJson(res, 400, { ok: false, code: 'bad-request', message: 'sessionId is missing or malformed' })
    return
  }
  try {
    sendJson(res, 200, await run(body))
  } catch (error) {
    sendJson(res, 500, { ok: false, code: 'internal-error', message: messageOf(error) })
  }
}

/** Answer one batch route; the operation validates its own body fields. */
async function serveBatch(req, res, peer, run) {
  const body = await admitJson(req, res, peer)
  if (body === undefined) return
  try {
    sendJson(res, 200, await run(body))
  } catch (error) {
    sendJson(res, 500, { ok: false, code: 'internal-error', message: messageOf(error) })
  }
}

/**
 * Report one Session's deletion preconditions and artifact inventory.
 * Read-only: nothing is written, stopped, or removed.
 * @param ctx - Host context.
 * @param config - resolved plugin config.
 * @param sessionId - the Session named by the caller.
 * @returns `{ ok, data }` or `{ ok: false, code, message }`.
 */
/**
 * The session's title for delete confirmation: the latest `session/title` event,
 * or a fallback to the first human prompt. Read from the log so it matches what
 * the confirmation dialog asks the user to type. Empty when unreadable.
 */
async function titleOfSession(ctx, sessionId) {
  let handle
  try {
    handle = await ctx.sessionPersistence.open(sessionId, 'read')
    const { events } = await handle.read()
    let title
    for (const event of events) {
      if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim() !== '') title = event.data.title
    }
    if (typeof title === 'string') return title.trim()
    for (const event of events) {
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
        const text = (event.data.content ?? []).filter(block => block?.type === 'text').map(block => block.text ?? '').join(' ').replace(/\s+/gu, ' ').trim()
        if (text !== '' && text !== '(empty message)' && text !== '[rewound]') return text.slice(0, 80)
      }
    }
    return ''
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => {})
  }
}

export async function inspectSession(ctx, config, sessionId) {
  const snapshot = await ctx.sessionPersistence.stat(sessionId)
  if (snapshot === undefined) {
    return { ok: false, code: 'not-found', message: `session "${sessionId}" does not exist` }
  }
  const header = snapshot.header
  const lastActivity = await lastActivityOf(snapshot)
  const live = isLive(ctx, sessionId)
  const reasons = []
  if (snapshot.formatStatus === 'migration-required') {
    reasons.push({
      code: 'migration-required',
      message: 'the stored log predates this format; open the Session once to migrate it, then delete it',
    })
  }
  if (snapshot.location?.kind !== 'jsonl') {
    reasons.push({
      code: 'unsupported-backend',
      message: 'only the shipped JSONL persistence backend is supported',
    })
  }
  const worktrees = ownedWorktrees(ctx, header)
  return {
    ok: true,
    data: {
      sessionId,
      createdAt: header.createdAt,
      lastActivity,
      sizeBytes: snapshot.sizeBytes ?? null,
      directory: snapshot.location?.path === undefined ? null : dirname(snapshot.location.path),
      eligible: reasons.length === 0,
      reasons,
      // A Session opened this run is deletable too: its work is stopped and its
      // turn awaited before the directory is removed, so nothing recreates it.
      live,
      runningTurn: live && ctx.get('agents')?.get(sessionId)?.status === 'running',
      childSessions: await countChildren(ctx, sessionId),
      worktree: worktrees[0]?.worktree ?? null,
      archived: ctx.workspaceRegistry.archivedSessionIds.includes(sessionId),
      pinned: ctx.workspaceRegistry.pinnedSessionIds.includes(sessionId),
      requireTitleConfirmation: config.requireTitleConfirmation,
      title: config.requireTitleConfirmation ? await titleOfSession(ctx, sessionId) : null,
    },
  }
}

/**
 * Permanently delete one Session and the artifacts it owns.
 * @param ctx - Host context.
 * @param config - resolved plugin config.
 * @param request - `{ sessionId, confirmTitle?, acknowledged?, stopActivity? }`.
 * @param undo - the mounted undo recorder handle; forgets the deleted session's snapshots.
 * @returns the deletion report, a refusal, or a stop request.
 */
export async function deleteSession(ctx, config, request, undo) {
  const sessionId = request.sessionId
  const inspected = await inspectSession(ctx, config, sessionId)
  if (inspected.ok !== true) return inspected
  const data = inspected.data
  if (!data.eligible) {
    const [first] = data.reasons
    return { ok: false, code: first.code, message: first.message, details: data }
  }
  if (config.requireTitleConfirmation) {
    const expected = String(data.title ?? '').trim()
    if (request.acknowledged !== true) {
      return { ok: false, code: 'title-required', message: 'explicit acknowledgement is required' }
    }
    // A session with no title/first prompt has nothing to type; acknowledgement
    // alone suffices (otherwise the empty-title match would be unsatisfiable).
    if (expected !== '' && (typeof request.confirmTitle !== 'string' || request.confirmTitle.trim() !== expected)) {
      return { ok: false, code: 'title-required', message: 'type the exact session title to confirm deletion' }
    }
  }

  const warnings = []
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  if (Array.isArray(activity) && activity.length > 0) {
    if (request.stopActivity !== true) {
      return { ok: false, code: 'needs-stop', message: 'planned work must be stopped first', activity }
    }
    // archiveSession({ stopActivity: true }) dispatches workspace/session-stop
    // itself AFTER the durable archive write — the event contract requires the
    // archive set to be durable when it dispatches, and a second pre-archive
    // dispatch would double-stop non-idempotent custom providers. Only an
    // ALREADY archived session needs the manual dispatch: the registry neither
    // asks nor stops for an id that is already archived.
    if (data.archived === true) {
      try {
        await ctx.parallel('workspace/session-stop', { sessionId })
      } catch (error) {
        warnings.push(`stop: ${messageOf(error)}`)
      }
    }
  }

  const wasPinned = data.pinned === true
  const alreadyArchived = data.archived === true
  // Register the worktree/cleanup listener BEFORE archiveSession(), because the
  // registry emits workspace/session-archived synchronously inside archiveSession()
  // and a fast reclamation could finish before a post-archive listener attaches.
  const worktreeWait = prepareWorktreeCleanup(ctx, config, sessionId, data.worktree, alreadyArchived)
  let archived = false
  try {
    await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    // Only roll back archives that THIS deletion created; an already-archived
    // session must stay archived on a later refusal or error.
    archived = !alreadyArchived
  } catch (error) {
    worktreeWait.cancel()
    // Without the archive gate a new turn could start mid-deletion and recreate
    // the Session, so a failed archive aborts rather than proceeding unsafe.
    return {
      ok: false,
      code: 'archive-failed',
      message: `could not archive the Session before deletion: ${messageOf(error)}`,
      details: { worktree: null, warnings },
    }
  }

  // Restore the pre-delete registry state on any refusal after archiving:
  // unarchive, and re-pin if it was pinned (archive drops the pin in the same
  // write and unarchive does not restore it). Pin requires the id unarchived first.
  const rollbackArchive = async () => {
    if (!archived) return
    try {
      await ctx.workspaceRegistry.unarchiveSession(sessionId)
    } catch (error) {
      warnings.push(`unarchive: ${messageOf(error)}`)
    }
    if (wasPinned) {
      try {
        await ctx.workspaceRegistry.pinSession(sessionId)
      } catch (error) {
        warnings.push(`repin: ${messageOf(error)}`)
      }
    }
  }

  // A live Agent holds an open write handle. Archiving blocks new turns, but a
  // turn already in flight must finish and flush before the directory goes, or
  // its closing append would recreate the deleted Session. An idle live Session
  // passes immediately; a stopped one settles within the bounded wait.
  if (data.live && !(await waitForIdle(ctx, sessionId, config.stopSettleMs))) {
    worktreeWait.cancel()
    await rollbackArchive()
    return {
      ok: false,
      code: 'still-running',
      message: 'the Session is still running a turn; stop it and try again',
      details: { worktree: null, warnings },
    }
  }

  const worktree = await worktreeWait.settle()

  try {
    await removeWithRetry(data.directory)
  } catch (error) {
    await rollbackArchive()
    return {
      ok: false,
      code: 'delete-failed',
      message: `could not remove ${String(data.directory)}: ${messageOf(error)}`,
      details: { stage: 'session-directory', worktree, warnings },
    }
  }

  const spill = config.deleteSpillArtifacts ? await removeSpill(config, sessionId, warnings) : []
  const projectionCache = await dropProjectionCache(ctx, sessionId, warnings)
  await dropAccounting(ctx, sessionId, warnings)
  // Forget the deleted session's rewind snapshots so the store does not accumulate.
  await undo?.forgetSession(sessionId)?.catch(error => warnings.push(`snapshots: ${messageOf(error)}`))
  ctx.logger.info(
    'session-delete: removed Session %s (%d bytes, worktree %s)',
    sessionId, data.sizeBytes ?? 0, worktree.status,
  )
  return {
    ok: true,
    data: {
      status: 'deleted',
      sessionId,
      bytes: data.sizeBytes ?? null,
      worktree,
      projectionCache,
      spill,
      warnings,
    },
  }
}

/** Whether the Session is attached to this process's stores. */
function isLive(ctx, sessionId) {
  return ctx.get('sessions')?.get(sessionId) !== undefined
    || ctx.get('agents')?.get(sessionId) !== undefined
}

/**
 * List one Workspace's Sessions with their deletion preconditions, for the
 * batch-cleanup picker. Read-only.
 * @param ctx - Host context.
 * @param config - resolved plugin config.
 * @param workspaceId - the Workspace whose Sessions are listed.
 * @returns `{ ok, data: { workspaceId, sessions } }` or a refusal.
 */
export async function batchInspect(ctx, config, workspaceId) {
  const workspace = typeof workspaceId === 'string' ? ctx.workspaceRegistry.get(workspaceId) : undefined
  if (workspace === undefined) {
    return { ok: false, code: 'not-found', message: `workspace "${String(workspaceId)}" does not exist` }
  }
  const sessions = []
  for (const sessionId of workspace.sessionIds) {
    const inspected = await inspectSession(ctx, config, sessionId)
    if (inspected.ok !== true) {
      sessions.push({ sessionId, eligible: false, reasons: [{ code: inspected.code, message: inspected.message }] })
      continue
    }
    sessions.push({
      sessionId,
      sizeBytes: inspected.data.sizeBytes,
      lastActivity: inspected.data.lastActivity,
      live: inspected.data.live,
      runningTurn: inspected.data.runningTurn,
      eligible: inspected.data.eligible,
      reasons: inspected.data.reasons,
    })
  }
  return { ok: true, data: { workspaceId, path: workspace.path, sessions } }
}

/**
 * Delete several Sessions in one call, then optionally reclaim attachments that
 * only the deleted Sessions referenced.
 *
 * Attachment reclamation is reference-counted: an object is removed only when a
 * deleted Session referenced it AND no remaining Session does. Anything still
 * used elsewhere — workspace-level or another Session's — is kept.
 * @param ctx - Host context.
 * @param config - resolved plugin config.
 * @param request - `{ sessionIds: string[], deepAttachments?: boolean }`.
 * @param undo - the mounted undo recorder handle, passed through to each deletion.
 * @returns per-session results, freed bytes, and the attachment report.
 */
export async function batchDelete(ctx, config, request, undo) {
  const ids = Array.isArray(request.sessionIds)
    ? [...new Set(request.sessionIds.filter(id => typeof id === 'string' && SESSION_ID.test(id)))]
    : []
  if (ids.length === 0) {
    return { ok: false, code: 'bad-request', message: 'sessionIds must be a non-empty array of session ids' }
  }
  const deep = request.deepAttachments === true
  if (config.requireTitleConfirmation) {
    return { ok: false, code: 'batch-title-required', message: 'title confirmation is enabled; batch delete is unavailable, delete sessions individually' }
  }
  const warnings = []

  // Capture the deleted Sessions' attachment references before their logs go.
  const deletedRefs = new Set()
  if (deep) {
    for (const id of ids) {
      const { refs } = await refsOfSession(ctx, id)
      for (const hex of refs) deletedRefs.add(hex)
    }
  }

  const results = []
  let freedBytes = 0
  for (const sessionId of ids) {
    const outcome = await deleteSession(ctx, config, { sessionId, stopActivity: true, acknowledged: true }, undo)
    if (outcome.ok === true) {
      freedBytes += outcome.data.bytes ?? 0
      results.push({ sessionId, ok: true, bytes: outcome.data.bytes ?? null })
    } else {
      results.push({ sessionId, ok: false, code: outcome.code, message: outcome.message })
    }
  }

  let attachments = { removed: 0, kept: 0, freedBytes: 0 }
  if (deep) {
    // Only sessions actually deleted stop being reference holders. A session whose
    // deletion failed is still on disk and must keep protecting its attachments.
    const deletedIds = new Set(results.filter(result => result.ok).map(result => result.sessionId))
    const remainingRefs = new Set()
    let unreadable = 0
    for (const snapshot of await ctx.sessionPersistence.list()) {
      const remainingId = snapshot.header.id
      if (deletedIds.has(remainingId)) continue
      const { refs, readable } = await refsOfSession(ctx, remainingId)
      if (!readable) { unreadable += 1; continue }
      for (const hex of refs) remainingRefs.add(hex)
    }
    if (unreadable > 0) {
      // Fail closed: an unreadable remaining Session might reference any of the
      // deleted attachments, so nothing can be proven unreferenced. Skip GC.
      attachments = { removed: 0, kept: deletedRefs.size, freedBytes: 0, skipped: true }
      warnings.push(`deep attachment GC skipped: ${unreadable} remaining session(s) could not be read; all attachments preserved`)
    } else {
      const reclaimable = new Set([...deletedRefs].filter(hex => !remainingRefs.has(hex)))
      attachments = await reclaimAttachments(ctx, reclaimable, warnings)
      // A skipped GC preserved everything the deleted sessions referenced.
      attachments.kept = attachments.skipped === true ? deletedRefs.size : deletedRefs.size - reclaimable.size
    }
  }

  ctx.logger.info('session-delete: batch removed %d/%d sessions (%d bytes), attachments %j',
    results.filter(r => r.ok).length, ids.length, freedBytes, attachments)
  return { ok: true, data: { results, freedBytes, attachments, warnings } }
}

/**
 * Every attachment sha256 referenced by one Session's log.
 *
 * Reads the decoded log and extracts content-addressed ids; an unreadable or
 * absent Session contributes nothing. Matching over text is conservative: a
 * hash mentioned only as prose still counts as a reference, which keeps an
 * object rather than risking a wrong deletion.
 * @param ctx - Host context.
 * @param sessionId - the Session whose references are collected.
 * @returns the set of 64-hex attachment digests.
 */
async function refsOfSession(ctx, sessionId) {
  const refs = new Set()
  const scan = (value) => {
    if (value === undefined || value === null) return
    for (const match of JSON.stringify(value).matchAll(/sha256:([a-f0-9]{64})/gu)) refs.add(match[1])
  }
  let handle
  try {
    handle = await ctx.sessionPersistence.open(sessionId, 'read')
    const { events } = await handle.read()
    scan(events)
    // Live sessions may hold newly appended events not yet flushed to disk, and
    // queued inbox items not yet written to the event log; scan both so deep GC
    // never drops an attachment a live session is about to use.
    const live = ctx.get('sessions')?.get(sessionId)
    if (typeof live?.snapshotEvents === 'function') scan(live.snapshotEvents())
    const inbox = ctx.get('agents')?.get(sessionId)?.inbox
    if (inbox !== undefined) {
      scan(inbox.nextTurn)
      scan(inbox.nextStep)
    }
    return { refs, readable: true }
  } catch {
    // An unreadable Session's references are UNKNOWN, not empty. Callers must
    // treat readable:false as "cannot prove unreferenced" and fail closed.
    return { refs, readable: false }
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Remove content-addressed attachment objects no remaining Session references.
 *
 * The attachment seam treats AttachmentId as opaque: consumers must neither
 * parse its representation nor derive filesystem paths from it. Object deletion
 * is therefore gated on a verifiable host-file-backed local-v1 layout, and every
 * deletion path is cross-checked against the provider's own imageHostPath /
 * fileHostPath derivation; any disagreement preserves the object (fail closed).
 * Reference counting stays the conservative text match in refsOfSession.
 * @param ctx - Host context.
 * @param reclaimable - the 64-hex digests proven unreferenced by remaining Sessions.
 * @param warnings - sink for non-fatal removal failures.
 * @returns counts and freed bytes (alias hardlinks are not double counted).
 */
async function reclaimAttachments(ctx, reclaimable, warnings) {
  const store = ctx.get('attachments')
  const root = store?.root
  if (root === undefined || reclaimable.size === 0) return { removed: 0, kept: 0, freedBytes: 0 }
  if (typeof root !== 'string'
    || typeof store.imageHostPath !== 'function'
    || typeof store.fileHostPath !== 'function'
    || basename(root) !== 'v1' || basename(dirname(root)) !== 'attachments'
    || !(await hasLocalV1Layout(root))) {
    warnings.push('deep attachment GC skipped: attachment store is not a verifiable host-file-backed local-v1 layout; all attachments preserved')
    return { removed: 0, kept: reclaimable.size, freedBytes: 0, skipped: true }
  }
  const within = (path) => typeof path === 'string' && (path === root || path.startsWith(root + sep))
  let removed = 0
  let freedBytes = 0
  for (const hex of reclaimable) {
    const bucket = hex.slice(0, 2)
    const attachmentId = `sha256:${hex}`
    // Provider-owned locations. undefined or a throw means this backend does
    // not host-store that component, so nothing may be deleted for it.
    let imagePath
    let aliasDir
    try { imagePath = store.imageHostPath({ attachmentId }) } catch { imagePath = undefined }
    try {
      const filePath = store.fileHostPath({ attachmentId, name: 'file' })
      aliasDir = typeof filePath === 'string' ? dirname(filePath) : undefined
    } catch { aliasDir = undefined }
    if (imagePath !== undefined && imagePath !== join(root, 'objects', bucket, hex)) {
      warnings.push(`attachment ${hex}: provider image path disagrees with the local-v1 layout; preserved`)
      continue
    }
    if (aliasDir !== undefined && aliasDir !== join(root, 'files', bucket, hex)) {
      warnings.push(`attachment ${hex}: provider file path disagrees with the local-v1 layout; preserved`)
      continue
    }
    if (imagePath === undefined && aliasDir === undefined) {
      warnings.push(`attachment ${hex}: provider exposes no host object location; preserved`)
      continue
    }
    // The normalized image and the verbatim file object hold the real bytes;
    // the files/ tree is hardlinked aliases, removed without counting bytes.
    // file-objects has no public hostPath API: derive the sibling only under
    // the verified layout signature and a provider-confirmed file alias.
    const dataPaths = []
    if (imagePath !== undefined) dataPaths.push(imagePath)
    if (aliasDir !== undefined) dataPaths.push(join(root, 'file-objects', bucket, hex))
    let touched = false
    for (const path of dataPaths) {
      if (!within(path)) continue
      try {
        const identity = await stat(path)
        await rm(path, { force: true })
        freedBytes += identity.size
        touched = true
      } catch (error) {
        if (error?.code !== 'ENOENT') warnings.push(`attachment ${hex}: ${messageOf(error)}`)
      }
    }
    if (aliasDir !== undefined && within(aliasDir)) {
      try {
        await rm(aliasDir, { recursive: true, force: true })
      } catch (error) {
        if (error?.code !== 'ENOENT') warnings.push(`attachment alias ${hex}: ${messageOf(error)}`)
      }
    }
    if (touched) removed++
  }
  return { removed, kept: 0, freedBytes }
}

/** Whether the root shows at least one directory of the shipped local-v1 object layout. */
async function hasLocalV1Layout(root) {
  for (const name of ['objects', 'file-objects', 'files']) {
    try {
      const identity = await stat(join(root, name))
      if (identity.isDirectory()) return true
    } catch { /* absent: try the next store directory */ }
  }
  return false
}

/**
 * Wait until the Session's Agent is no longer running a turn.
 *
 * The archive admission reports a running turn as activity and the stop path
 * cancels it without awaiting settlement, so the caller polls here before
 * removing the directory. An idle or absent Agent resolves at once.
 * @param ctx - Host context.
 * @param sessionId - the Session whose Agent is watched.
 * @param timeoutMs - bounded wait before reporting the turn still running.
 * @returns true once no turn is running, false when the wait expired.
 */
async function waitForIdle(ctx, sessionId, timeoutMs) {
  const running = () => ctx.get('agents')?.get(sessionId)?.status === 'running'
  const deadline = Date.now() + timeoutMs
  while (running() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return !running()
}

/** The Session's own recorded checkouts, newest first, when the projection cache holds them. */
function ownedWorktrees(ctx, header) {
  const cached = ctx.get('sessionProjections')?.getProjectionsFromCache?.(header, ['worktree'])
    ?? ctx.get('sessionProjectionCache')?.cachedSnapshot?.(header, ['worktree'])
  const created = cached?.values?.worktree
  if (!Array.isArray(created)) return []
  return created.filter(entry => entry?.owned === true && typeof entry?.worktree?.path === 'string')
}

/**
 * Subscribe to the shipped worktree reclamation BEFORE archiveSession() fires,
 * so a fast cleanup is captured and never missed.
 *
 * A checkout is removed only when the official inspection proves it clean and
 * unreferenced; the branch is never deleted. Every other outcome retains it,
 * which the caller reports instead of failing the Session deletion.
 */
function prepareWorktreeCleanup(ctx, config, sessionId, owned, alreadyArchived) {
  if (owned === null || owned === undefined) {
    return { cancel: () => {}, settle: async () => ({ status: 'absent' }) }
  }
  const worktrees = ctx.get('worktrees')
  if (worktrees === undefined) {
    return { cancel: () => {}, settle: async () => ({ status: 'unavailable', path: owned.path, branch: owned.branch }) }
  }
  if (alreadyArchived) {
    // archiveSession() is a no-op for an already-archived id and does not emit
    // workspace/session-archived, so no new worktree/cleanup event will fire.
    return { cancel: () => {}, settle: async () => ({ status: 'already-archived', path: owned.path, branch: owned.branch }) }
  }
  let resolvedStatus
  let resolver
  let disposed = false
  let dispose = () => {}
  const stopListening = () => {
    if (disposed) return
    disposed = true
    dispose()
  }
  dispose = ctx.on('worktree/cleanup', (info) => {
    if (info?.sessionId !== sessionId) return
    const status = info?.cleanup?.status
    if (status === 'scheduled') return
    resolvedStatus = status
    stopListening()
    resolver?.(status)
  })
  return {
    cancel: stopListening,
    settle: async () => {
      if (resolvedStatus !== undefined) {
        return { status: resolvedStatus, path: owned.path, branch: owned.branch }
      }
      const status = await new Promise((resolve) => {
        let done = false
        let timer
        const finish = (value) => {
          if (done) return
          done = true
          stopListening()
          if (timer !== undefined) clearTimeout(timer)
          resolve(value)
        }
        resolver = finish
        timer = setTimeout(() => finish('timeout'), config.worktreeTimeoutMs)
      })
      return { status, path: owned.path, branch: owned.branch }
    },
  }
}

/** Most recent activity: the header timestamp or the log's own mtime, whichever is later. */
async function lastActivityOf(snapshot) {
  const path = snapshot.location?.path
  const createdAt = snapshot.header.createdAt ?? 0
  if (path === undefined) return createdAt
  try {
    const identity = await stat(path)
    return Math.max(createdAt, identity.mtimeMs)
  } catch {
    return createdAt
  }
}

/** Number of Sessions that name this one as their fork parent. */
async function countChildren(ctx, sessionId) {
  try {
    const stored = await ctx.sessionPersistence.list()
    return stored.filter(entry => entry.header.parentSession === sessionId).length
  } catch {
    return 0
  }
}

/** Delete spill output for this Session across the default and configured roots. */
async function removeSpill(config, sessionId, warnings) {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
  const name = `session-${hash}`
  const roots = new Set(config.spillRoots)
  try {
    for (const entry of await readdir(tmpdir(), { withFileTypes: true })) {
      if (entry.isDirectory() && SPILL_ROOT.test(entry.name)) roots.add(join(tmpdir(), entry.name))
    }
  } catch (error) {
    warnings.push(`spill-scan: ${messageOf(error)}`)
  }
  const removed = []
  for (const root of roots) {
    const directory = join(root, name)
    try {
      const identity = await lstat(directory)
      // Refuse symlinks so a redirected spill entry can never delete outside its root.
      if (identity.isSymbolicLink() || !identity.isDirectory()) continue
      await rm(directory, { recursive: true, force: true })
      removed.push(directory)
    } catch (error) {
      if (error?.code !== 'ENOENT') warnings.push(`spill: ${directory}: ${messageOf(error)}`)
    }
  }
  return removed
}

/** Drop this Session's projection-cache document from the already-open domain. */
async function dropProjectionCache(ctx, sessionId, warnings) {
  const domain = ctx.get('storageDomain')?.get?.(PROJECTION_CACHE_DOMAIN)
  const table = domain?.table?.(PROJECTION_CACHE_TABLE)
  if (table === undefined) return false
  try {
    await table.delete(sessionId)
    return true
  } catch (error) {
    warnings.push(`projection-cache: ${messageOf(error)}`)
    return false
  }
}

/** Remove the Workspace accounting, the pin, and the archive entry this deletion invalidates. */
async function dropAccounting(ctx, sessionId, warnings) {
  const registry = ctx.workspaceRegistry
  for (const workspace of registry.list()) {
    if (!workspace.sessionIds.includes(sessionId)) continue
    try {
      await workspace.detachSession(sessionId)
    } catch (error) {
      warnings.push(`workspace-account: ${messageOf(error)}`)
    }
  }
  if (registry.pinnedSessionIds.includes(sessionId)) {
    try {
      await registry.unpinSession(sessionId)
    } catch (error) {
      warnings.push(`unpin: ${messageOf(error)}`)
    }
  }
  if (registry.archivedSessionIds.includes(sessionId)) {
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      warnings.push(`unarchive: ${messageOf(error)}`)
    }
  }
}

/** Remove one tree, retrying the transient Windows handle contention a live GUI can cause. */
async function removeWithRetry(directory, attempts = 3) {
  let last
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      last = error
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 150 * 2 ** attempt))
    }
  }
  throw last
}

/** Read one bounded JSON body. */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  const parsed = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('request body must be a JSON object')
  return parsed
}

/** Answer one JSON response. */
function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

/** Read a message off an arbitrary thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}