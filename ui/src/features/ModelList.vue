<script setup lang="ts">
/**
 * The model list, mounted into <ul id="model-list">. The − remove button disables itself
 * through the event target, not per-row state: it is feedback for one in-flight request.
 */
import { computed } from 'vue';
import { agentFilter } from './agent-list-state.js';
import { modelRows } from './model-list-state.js';
import { NO_MATCH, filterList } from '../core/list-filter.js';
import { hostHealth } from './ollama-cards-state.js';

const emit = defineEmits<{
  (e: 'pick', id: string): void;
  (e: 'remove', id: string, btn: HTMLButtonElement): void;
  (e: 'load', id: string, btn: HTMLButtonElement): void;
}>();

// Bound, not template text: prettier wraps a bare glyph onto its own line and Vue then
// renders the surrounding whitespace.
const REMOVE_GLYPH = '\u2212';

const EMPTY = 'No models selected yet — use + on a server below, or “Add model endpoint…” for anything else.';
const DOWN = 'Unreachable';
const SERVING: Record<string, string> = { ready: 'Loaded', loading: 'Loading', off: 'Not loaded' };
const LOAD = 'Load';

const rows = computed(() => filterList(modelRows.value, agentFilter.value, (r) => `${r.title} ${r.host ?? ''}`));

function onLoad(ev: MouseEvent, id: string) {
  ev.stopPropagation();
  emit('load', id, ev.currentTarget as HTMLButtonElement);
}

function onRemove(ev: MouseEvent, id: string) {
  ev.stopPropagation();
  emit('remove', id, ev.currentTarget as HTMLButtonElement);
}
</script>

<template>
  <li v-if="rows.length === 0" :style="{ cursor: 'default', opacity: 0.6 }">{{ modelRows.length ? NO_MATCH : EMPTY }}</li>
  <template v-else>
    <li
      v-for="row in rows"
      :key="row.id"
      :data-model-id="row.id"
      v-bind="row.active ? { class: 'active' } : {}"
      role="button"
      tabindex="0"
      @click="emit('pick', row.id)"
      @keydown.enter.prevent="emit('pick', row.id)"
      @keydown.space.prevent="emit('pick', row.id)"
    >
      <span :class="`model-kind-badge kind-${row.badgeKind}`">{{ row.badgeText }}</span>
      <span
        v-if="row.serving"
        :class="`serve-dot ${row.serving}`"
        role="img"
        :title="SERVING[row.serving]"
        :aria-label="SERVING[row.serving]"
      ></span>
      <span class="model-row-name">{{ row.title }}</span>
      <span v-if="row.hint" class="model-row-hint">{{ row.hint }}</span>
      <span v-else-if="row.host" class="model-row-host"
        ><span
          v-if="row.healthKey && hostHealth[row.healthKey]?.status === 'down'"
          class="host-dot down"
          role="img"
          :title="DOWN"
          :aria-label="DOWN"
        ></span
        >{{ row.host }}</span
      >
      <span v-if="row.uses > 0" class="model-row-uses">{{ row.uses }}×</span>
      <button v-if="row.canLoad" type="button" class="btn btn-ghost model-load-btn" @click="onLoad($event, row.id)">{{ LOAD }}</button>
      <button
        type="button"
        class="btn btn-ghost select-toggle on"
        title="Remove from selectable models"
        aria-label="Remove from selectable models"
        @click="onRemove($event, row.id)"
      >{{ REMOVE_GLYPH }}</button>
    </li>
  </template>
</template>
