// ── Admin ────────────────────────────────────────────────────────────────────
// Settings for the INSTALLATION, as opposed to Settings, which is settings for YOU.
//
// GATED ON ANY ADMIN, not owner: each block hides itself when its endpoint
// answers 403, so a scoped admin sees exactly what they can act on (including
// About/versions, which is anyAdmin) without a second copy of the rule here.
import { $ } from '../core/dom.js';
import { adminActive } from './views-state.js';
import { closeView, hideOtherFullViews, openFullView, openView } from './views.js';
import { renderSettingsWizardButton } from './wizard.js';
import { renderAutoLearnSetting } from './learn.js';
import { renderToolSecrets } from './agents.js';
import { loadAuditLog } from './audit-log.js';
import { renderPublishingSettings } from './publishing.js';
import { renderScalingSettings } from './scaling.js';
import {
  renderAboutSettings,
  renderAgentActivitySettings,
  renderAuditSettings,
  renderBackupSettings,
  renderCredentialsSettings,
  renderPrejudgeSettings,
  renderSelfTest,
} from './settings.js';

/**
 * Hide a group whose every block hid itself, so a scoped admin never sees
 * headings over empty space. Asks the rendered children rather than re-deriving
 * the permission rule: a second source of truth for who may see what drifts.
 */
export function syncAdminGroups(): void {
  for (const group of document.querySelectorAll<HTMLElement>('#admin .admin-group')) {
    const blocks = group.querySelectorAll('.settings-credentials, .settings-feature');
    group.hidden = blocks.length > 0 && [...blocks].every((b) => b.hasAttribute('hidden'));
  }
  // Same rule one level up: a tab whose every group hid itself goes too.
  const tabs = [...document.querySelectorAll<HTMLElement>('#admin .admin-tabs [data-admin-tab]')];
  for (const tab of tabs) tab.hidden = adminGroupsFor(tab.dataset.adminTab).every((g) => g.hidden);
  const current = tabs.find((t) => t.classList.contains('active'));
  if (!current || current.hidden) setAdminTab(tabs.find((t) => !t.hidden)?.dataset.adminTab);
}

function adminGroupsFor(tab?: string): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`#admin .admin-group[data-admin-tab="${tab}"]`)];
}

/** Show one tab's groups. Uses a class, not `hidden`: `hidden` on a group
 *  belongs to syncAdminGroups (permission), and the two must not overwrite each other. */
export function setAdminTab(name?: string): void {
  for (const tab of document.querySelectorAll<HTMLElement>('#admin .admin-tabs [data-admin-tab]')) {
    const on = tab.dataset.adminTab === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const group of document.querySelectorAll<HTMLElement>('#admin .admin-group')) {
    group.classList.toggle('tab-off', group.dataset.adminTab !== name);
  }
}

export function wireAdminTabs(): void {
  for (const tab of document.querySelectorAll<HTMLElement>('#admin .admin-tabs [data-admin-tab]')) {
    tab.addEventListener('click', () => setAdminTab(tab.dataset.adminTab));
  }
  setAdminTab('access');
}

// The menu entry is revealed in core/ws.ts on the /api/users success that
// reveals Permissions: a second probe here could disagree with the first.

function openAdmin(): void {
  openFullView(() => {
    hideOtherFullViews('admin');
    adminActive.value = true;
    $('#chat')!.hidden = true;
    $('#admin')!.hidden = false;
    $('#overflow-btn')?.classList.add('active');
    $('#app')!.classList.add('in-dashboard');
    $('#app')!.classList.remove('in-room');
    // Every renderer decides its own block's visibility, so the group sync has
    // to run AFTER the async ones settle — otherwise it reads a half-rendered
    // page and hides a group that was about to fill in.
    renderSettingsWizardButton();
    renderCredentialsSettings();
    renderPrejudgeSettings();
    renderBackupSettings();
    void Promise.allSettled([
      renderSelfTest(),
      renderToolSecrets(),
      renderPublishingSettings(),
      renderAutoLearnSetting(),
      renderAuditSettings(),
      renderAgentActivitySettings(),
      loadAuditLog(),
      renderAboutSettings(),
      renderScalingSettings(),
    ]).then(syncAdminGroups);
    openView('admin', teardownAdmin);
  });
}

function teardownAdmin(): void {
  adminActive.value = false;
  $('#chat')!.hidden = false;
  $('#admin')!.hidden = true;
  $('#overflow-btn')?.classList.remove('active');
  $('#app')!.classList.remove('in-dashboard');
}

export function toggleAdmin(): void {
  if (adminActive.value) closeView('admin');
  else openAdmin();
}
