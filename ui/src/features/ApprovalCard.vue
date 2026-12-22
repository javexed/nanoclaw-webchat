<script setup lang="ts">
/**
 * One approval card — the <li> form shared by the panel list and the in-transcript
 * card (the toast form is built by renderApprovalCard). Busy and error state come from
 * module refs keyed by questionId, because one approval can be on screen twice. A
 * request with no options, or an empty array, falls back to Approve/Reject.
 */
import { marked } from '/marked.min.js';
import DOMPurify from '/dompurify.min.js';
import { approvalCardText, approvalRawPayload } from './approval-card-text.js';
import { ref } from 'vue';

import { approvalBusy, approvalDecided, approvalErrors } from './approvals-state.js';

/**
 * Triage — why this request is in front of a human. Chips are checkable CLAIMS, never
 * a risk level or confidence score: the triage model cannot withhold a review, so it
 * must not be trusted to reassure either. Never-list chips are authoritative
 * (deterministic) and render beside model chips so a disagreement stays visible. The
 * note makes ABSENCE legible: "no chips" must never read as "screened, nothing found".
 */
const TIER_NOTE: Record<string, string> = {
  unscreened: 'Not screened',
  heuristic: 'Always requires a human',
  unavailable: 'Screening unavailable',
};

const triage = () => props.approval.triage as
  | { tier: string; reason: string; flags: string[]; heuristic: string[]; reversible: string }
  | undefined;

/** Never-list flags first — they are the ones that need no trust. */
const triageChips = (): Array<{ flag: string; authoritative: boolean }> => {
  const t = triage();
  if (!t) return [];
  const heuristic = Array.isArray(t.heuristic) ? t.heuristic : [];
  const model = Array.isArray(t.flags) ? t.flags : [];
  return [
    ...heuristic.map((flag) => ({ flag, authoritative: true })),
    ...model.filter((f) => !heuristic.includes(f)).map((flag) => ({ flag, authoritative: false })),
  ];
};

/** The model's one-line reason when it has one, else why no reason exists. */
const triageNote = (): string => {
  const t = triage();
  if (!t) return TIER_NOTE.unscreened;
  if (t.tier === 'model') return t.reason || '';
  return TIER_NOTE[t.tier] || '';
};

const chipTitle = (authoritative: boolean) =>
  authoritative ? 'Always requires a human' : 'Proposed by the triage model — check it against the payload';

const props = defineProps<{
  approval: any;
  onRespond: (questionId: string, value: string, reason?: string) => void;
}>();

/** "Reject with reason…" asks for the reason right on the card, then rejects with it. */
const REJECT_WITH_REASON = 'reject_with_reason';
const askingReason = ref(false);
const reason = ref('');
const pick = (value: string) => {
  if (value === REJECT_WITH_REASON) {
    askingReason.value = true;
    return;
  }
  props.onRespond(props.approval.questionId, value);
};
const sendReason = () => {
  const r = reason.value.trim();
  if (r) props.onRespond(props.approval.questionId, REJECT_WITH_REASON, r);
};

const FALLBACK = [
  { label: 'Approve', value: 'approve' },
  { label: 'Reject', value: 'reject' },
];

const options = () =>
  Array.isArray(props.approval.options) && props.approval.options.length ? props.approval.options : FALLBACK;

const payloadText = (p: any) => (typeof p === 'string' ? p : JSON.stringify(p, null, 2));
const cardText = () => approvalCardText(props.approval);
const rawPayload = () => approvalRawPayload(props.approval);
// The text is Markdown (code spans, ```diff blocks, bullets): rendered with the
// transcript's sanitizer config. Diff lines get a +/- class so additions and
// removals read at a glance. Null on any failure: the template falls back to text.
const DIFF_BLOCK = /<code class="language-diff">([\s\S]*?)<\/code>/g;
const diffLines = (code: string): string =>
  code
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => `<span class="${l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : 'diff-ctx'}">${l || ' '}</span>`)
    .join('');
const cardHtml = (): string | null => {
  const text = cardText();
  if (!text) return null;
  try {
    const html = String(marked.parse(text)).replace(DIFF_BLOCK, (_m, code) => `<code class="language-diff">${diffLines(code)}</code>`);
    return DOMPurify.sanitize(html, {
      FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'option', 'style'],
      FORBID_ATTR: ['style'],
    });
  } catch {
    return null;
  }
};
const btnClass = (v: string) => (v === 'approve' ? 'approve' : v === 'reject' ? 'reject' : '');
</script>

<template>
  <li class="approval-card" :data-question-id="approval.questionId">
    <div class="approval-title">{{ approval.title || approval.action || 'Approval requested' }}</div>
    <div v-if="triageChips().length || triageNote()" class="approval-triage">
      <span
        v-for="c in triageChips()"
        :key="c.flag"
        class="triage-flag"
        :class="{ authoritative: c.authoritative }"
        :title="chipTitle(c.authoritative)"
      >{{ c.flag }}</span>
      <span v-if="triageNote()" class="triage-note">{{ triageNote() }}</span>
    </div>
    <div v-if="cardHtml()" class="approval-text md" v-html="cardHtml()"></div>
    <p v-else-if="cardText()" class="approval-text">{{ cardText() }}</p>
    <details v-if="rawPayload()" class="approval-details">
      <summary>Details</summary>
      <pre class="approval-payload">{{ payloadText(rawPayload()) }}</pre>
    </details>
    <div v-if="approvalDecided[approval.questionId]" class="approval-decided" role="status">
      <template v-if="approvalDecided[approval.questionId] === 'approve'">
        <span class="btn-spinner" aria-hidden="true"></span>Approved · working on it…
      </template>
      <template v-else>Rejected</template>
    </div>
    <form v-else-if="askingReason" class="approval-actions approval-reason" @submit.prevent="sendReason">
      <input
        v-model="reason"
        type="text"
        maxlength="500"
        placeholder="Reason"
        aria-label="Reason"
        autofocus
        @keydown.esc="askingReason = false"
      />
      <button type="button" @click="askingReason = false">Cancel</button>
      <button
        type="submit"
        class="reject"
        :disabled="!reason.trim() || approvalBusy.has(approval.questionId) || undefined"
      >Reject</button>
    </form>
    <div v-else class="approval-actions">
      <button
        v-for="(o, i) in options()"
        :key="i"
        :class="btnClass(o.value)"
        :disabled="approvalBusy.has(approval.questionId) || undefined"
        @click="pick(o.value)"
      >{{ o.label || o.value }}</button>
    </div>
    <div v-if="approvalErrors[approval.questionId]" class="approval-error">{{
      approvalErrors[approval.questionId]
    }}</div>
  </li>
</template>
