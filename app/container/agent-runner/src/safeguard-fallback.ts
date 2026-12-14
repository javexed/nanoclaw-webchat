/**
 * Anthropic's safety filter sometimes refuses a normal turn ("Opus 5's
 * safeguards flagged this message … This sometimes happens with safe, normal
 * conversations", detail `[reasoning_extraction]`). Claude Code reports it as
 * the turn's error RESULT text, with no error field, so the room got the
 * generic "something went wrong" notice and the agent no answer.
 *
 * The poll loop gives such a turn one rerun on a fallback model, resuming the
 * same conversation (the API's own advice: "change your model"); a rerun that
 * is refused too, or a turn that can't be rerun, gets SAFEGUARD_NOTICE.
 *
 * NANOCLAW_SAFEGUARD_FALLBACK_MODEL picks the model (a Claude Code alias or
 * id; default `sonnet`); empty turns the rerun off and leaves the notice.
 */
import { registerProviderQueryOptionsContributor } from './providers/hooks.js';

const BLOCKED = [/safeguards flagged this message/i, /can't respond to this message with/i];

/** Is this failure text the safety filter refusing the turn? */
export function isSafeguardBlock(text: string | null | undefined): boolean {
  return !!text && BLOCKED.some((re) => re.test(text));
}

export const SAFEGUARD_NOTICE = "Blocked by Anthropic's safety filter. Send again or rephrase.";

/** The notice for a safety-filter refusal, or null for any other failure. */
export function safeguardNotice(text: string | null | undefined): string | null {
  return isSafeguardBlock(text) ? SAFEGUARD_NOTICE : null;
}

/** The model a refused turn is rerun on; '' = no rerun. */
export function fallbackModel(): string {
  return (process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL ?? 'sonnet').trim();
}

/** What the room sees before the rerun's answer. */
export function rerunNote(model = fallbackModel()): string {
  const label = /^(sonnet|opus|haiku)$/i.test(model) ? model[0].toUpperCase() + model.slice(1).toLowerCase() : model;
  return `Blocked by Anthropic's safety filter. Answering with ${label}.`;
}

/** QueryInput.moduleInput key that marks the rerun query. */
export const SAFEGUARD_RERUN_INPUT = 'safeguardRerun';

registerProviderQueryOptionsContributor((input) => {
  if (input.moduleInput?.[SAFEGUARD_RERUN_INPUT] !== true) return null;
  const model = fallbackModel();
  return model ? { model } : null;
});
