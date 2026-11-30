/** One-shot delegation into an OpenCode session (new or continued). */
import { asyncPrompt, buildPrompt, promptFailureMessage, remoteFailure } from './delegate.js'
import { ensureSession, trackRun, prepareTurn, abortRemote, parentSessionId, titleFromTask, normalizeSessionTitle } from './session-run.js'
import { invalidateSnapshot } from './snapshot.js'
import { modelLabel } from './config.js'
import { parseStructured } from './structured.js'
import { snapshotUsage } from './run-usage.js'

export { matchesSchema, parseStructured } from './structured.js'

/**
 * Classify a thrown failure: was it *us* stopping the wait (cancel/timeout) on a
 * remote that may still be running? Remote failures (`opencode: remote session
 * failed …`, code from the platform) are never "gave up", even when their text
 * contains "aborted" or "timeout".
 */
export function classifyFailure(error, signal) {
  const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  const aborted = (signal !== undefined && signal !== null && signal.aborted === true)
    || /^opencode: aborted/.test(message)
    || code === 'opencode.aborted'
  const gaveUp = aborted
    || code === 'opencode.timeout'
    || /^opencode: (timeout|gave up)/.test(message)
    || /aborted due to timeout|timed out/i.test(message)
  return { aborted: aborted, gaveUp: gaveUp, message: message }
}


export function createDelegate(options) {
  const watchInteractions = options.watchInteractions
  const activeRuns = options.activeRuns
  const subscribeIdle = options.subscribeIdle
  const ledger = options.ledger
  const validateJsonSchema = options.validateJsonSchema
  const assertJsonSchema = options.assertJsonSchema

  return async function delegate(server, directory, task, sessionId, opts) {
    const continuing = typeof sessionId === 'string' && sessionId !== ''
    const effectiveDirectory = continuing ? undefined : directory
    const jsonSchema = opts !== undefined ? opts.jsonSchema : undefined
    const instruction = jsonSchema === undefined ? '' : '\n\nReturn ONLY a JSON object (no prose, no code fences) matching this JSON schema:\n' + JSON.stringify(jsonSchema)
    const promptTask = task + instruction
    const explicitTitle = opts !== undefined ? normalizeSessionTitle(opts.title, { maxLength: 120 }) : ''
    const row = ledger === undefined || ledger === null ? null : ledger.begin({
      kind: 'delegate',
      server: server.id,
      task: task,
      directory: directory,
      model: opts !== undefined && opts.model !== undefined ? modelLabel(opts.model) : undefined,
      parent: parentSessionId(opts !== undefined ? opts.dshAgent : undefined),
    })
    let id
    try {
      id = await ensureSession(server, {
        sessionId: continuing ? sessionId : undefined,
        // The title is the only identity a delegated session has in OpenCode's
        // own list/sidebar and on the board; a constant one made every delegation
        // of a batch indistinguishable. Derive it from the task, or take the
        // caller's explicit title when one was supplied.
        title: explicitTitle !== '' ? explicitTitle : 'dsh delegate: ' + titleFromTask(task),
        directory: directory,
        agent: opts !== undefined ? opts.agent : undefined,
        model: opts !== undefined ? opts.model : undefined,
        errorPrefix: 'opencode: cannot create a session on ' + server.id,
      })
    } catch (error) {
      if (row !== null) ledger.finish(row, { stopReason: 'error', error: error })
      throw error
    }
    if (row !== null) ledger.attach(row, id, snapshotUsage(server, id))
    const signal = opts !== undefined ? opts.signal : undefined
    const finish = trackRun(server, id, {
      directory: effectiveDirectory,
      agent: opts !== undefined ? opts.dshAgent : undefined,
      signal: signal,
      watchInteractions: watchInteractions,
      activeRuns: activeRuns,
    })
    try {
      // v2 keeps agent/model as session state: fresh sessions got them at
      // creation, continued sessions need them applied before the prompt.
      if (continuing && opts !== undefined) await prepareTurn(server, id, opts)
      const prompt = await buildPrompt(server, promptTask, opts)
      const outcome = await asyncPrompt(server, id, prompt, effectiveDirectory, signal, subscribeIdle)
      finish()
      invalidateSnapshot(server)
      const structured = outcome.structured !== undefined ? outcome.structured : (jsonSchema === undefined ? undefined : parseStructured(outcome.text, jsonSchema, validateJsonSchema, assertJsonSchema))
      // Same mapping the provider uses (lib/provider.js stopReasonFor): a
      // truncated, filtered or errored turn is an abnormal ending even though
      // no transport error was thrown, and a cancelled one is "aborted".
      const cancelTone = signal !== undefined && signal !== null && signal.aborted === true
      const stopReason = cancelTone
        ? 'aborted'
        : ((outcome.finish === 'error' || outcome.error !== undefined)
            ? 'error'
            : (outcome.finish === 'length' ? 'max-tokens' : (outcome.finish === 'content-filter' ? 'refusal' : 'completed')))
      // A promised schema that the answer does not satisfy is a failure (the
      // provider path settles it the same way); never hand back prose as "ok".
      if (jsonSchema !== undefined && stopReason === 'completed' && structured === undefined) {
        throw new Error('opencode: structured output did not match the requested schema (remote session ' + id + ')')
      }
      // A remote turn that ended with `finish=error` is a failed run, not a
      // successful one with partial text. Reuse the provider's failure object so
      // the ledger gets errorName/errorCode too.
      if (stopReason === 'error') {
        throw outcome.error !== undefined
          ? remoteFailure({ error: outcome.error })
          : new Error('opencode: remote session failed (finish=error)')
      }
      // `max-tokens` / `refusal` are abnormal endings without a thrown error;
      // record the reason so a failed row is never "failed but no reason".
      const reason = stopReason === 'max-tokens'
        ? new Error('opencode: reply hit the token limit (finish=length)')
        : (stopReason === 'refusal' ? new Error('opencode: reply was blocked by the content filter (finish=content-filter)') : undefined)
      if (row !== null) ledger.finish(row, { stopReason: stopReason, error: reason, usage: snapshotUsage(server, id) })
      return { sessionId: id, text: outcome.text === '' ? '(remote agent returned no text)' : outcome.text, structured: structured }
    } catch (error) {
      finish()
      // An abort reaches here as a thrown `opencode: aborted*`; recording it as
      // "failed" would make cancelled runs look like broken ones.
      const classified = classifyFailure(error, signal)
      const message = classified.message
      const aborted = classified.aborted
      if (row !== null) ledger.finish(row, { stopReason: aborted ? 'aborted' : 'error', error: error, usage: snapshotUsage(server, id) })
      // A timeout / caller cancel means *we* stopped waiting; the remote turn is
      // still running and burning tokens. Abort it (bounded) before surfacing
      // the failure, and keep the session id so the caller can inspect or
      // continue it — the bare "opencode: timeout" left no way back.
      const gaveUp = classified.gaveUp
      const sessionNote = ' (remote session ' + id + (gaveUp ? ', aborted' : '') + ')'
      if (gaveUp) {
        try { await abortRemote(server, id) } catch (abortError) {}
      }
      if (error !== null && typeof error === 'object' && error.name === 'OpenCodeError') {
        throw new Error(promptFailureMessage(error, server, effectiveDirectory) + (gaveUp ? sessionNote : ''))
      }
      if (gaveUp) throw new Error(message + sessionNote)
      throw error
    }
  }
}