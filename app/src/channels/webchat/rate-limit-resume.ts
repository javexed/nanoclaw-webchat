// Resume an agent after a shared rate limit resets.
//
// When a turn hits the usage limit, the runner ends it with a notice that
// carries the reset time (`limitResetsAt`, poll-loop.ts). Nothing woke the
// agent afterwards: a long piece of work stayed stopped until someone noticed
// and wrote to it. Webchat's deliver() calls this as it stores such a notice:
// it queues one message into the SAME session, due a little after the reset,
// so the agent picks up with its conversation intact.
//
// One mechanism per notice. The room's limit retry (limit-retry.ts) re-sends
// a person's message at the reset; when one is pending for the notice's
// thread the caller skips this, so one notice never gives two turns. A fixed
// id per reset and session keeps a re-delivered notice from queueing twice.
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';

/** After the reset, before the resume is due. */
export const RESUME_DELAY_MS = 2 * 60_000;

export const RESUME_TEXT =
  'The usage limit has reset. If you were in the middle of something when it hit, check the state of anything you had started and carry on from where you stopped. If not, there is nothing to do: do not reply.';

export interface ResumeTarget {
  agentGroupId: string;
  sessionId: string;
  /** The notice's reset (epoch ms). */
  resetsAt: number;
}

/** Queue the resume for a rate-limit notice just delivered. */
export async function queueRateLimitResume(
  t: ResumeTarget,
  now = Date.now(),
  write: typeof writeSessionMessage = writeSessionMessage,
): Promise<void> {
  const due = new Date(Math.max(t.resetsAt, now) + RESUME_DELAY_MS).toISOString();
  try {
    await write(t.agentGroupId, t.sessionId, {
      id: `rate-limit-resume-${t.resetsAt}`,
      kind: 'chat',
      timestamp: new Date(now).toISOString(),
      platformId: t.agentGroupId,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({ text: RESUME_TEXT, sender: 'system', senderId: 'system' }),
      processAfter: due,
    });
    log.info('Rate limit: resume queued', { sessionId: t.sessionId, agentGroupId: t.agentGroupId, due });
  } catch (err) {
    // The same id: already queued. Anything else breaks what the notice told the person.
    if (/UNIQUE constraint|already exists/i.test(String(err))) return;
    log.warn('Rate limit: resume not queued', { sessionId: t.sessionId, err: String(err).slice(0, 200) });
  }
}
