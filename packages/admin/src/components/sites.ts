// ABOUTME: Sites overview page displaying KPI summary, sites table, and deploy groups.
// ABOUTME: Supports site search, status filtering, site creation, and group deploys.

import './site-card.js';
import './new-site-modal.js';
import { showToast } from './toast.js';
import { showConfirm } from './confirm-dialog.js';

interface Site {
  id: string;
  name: string;
  subdomain?: string;
  status: 'running' | 'stopped' | 'building' | 'error' | 'sleeping';
  visibility?: 'public' | 'private';
  gitUrl?: string;
  git_url?: string;
  url?: string;
  persistent_storage?: number;
  cpu_pct?: number | null;
  mem_pct?: number | null;
  last_deployed_at?: string | null;
}

interface DeployGroup {
  id: string;
  name: string;
  sites: Array<Pick<Site, 'id' | 'name' | 'status'>>;
}

type StatusFilter = 'all' | 'running' | 'sleeping' | 'other';

const ICON_SEARCH = `<svg class="search-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.25" cy="7.25" r="4.75"/><path d="M10.75 10.75L14 14"/></svg>`;
const ICON_PLUS = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>`;

class DeploySites extends HTMLElement {
  private sites: Site[] = [];
  private groups: DeployGroup[] = [];
  private loading: boolean = true;
  private searchQuery: string = '';
  private statusFilter: StatusFilter = 'all';
  private showModal: boolean = false;
  private editingGroup: DeployGroup | null = null;
  private handleSiteUpdated = () => this.loadSites();
  private handleSiteDeleted = () => this.loadSites();

  connectedCallback() {
    this.render();
    this.loadSites();
    this.addEventListener('site-created', () => this.handleSiteCreated());
    window.addEventListener('site-updated', this.handleSiteUpdated);
    window.addEventListener('site-deleted', this.handleSiteDeleted);
  }

  disconnectedCallback() {
    window.removeEventListener('site-updated', this.handleSiteUpdated);
    window.removeEventListener('site-deleted', this.handleSiteDeleted);
  }

  async loadSites() {
    this.loading = true;
    this.render();

    try {
      const [sitesResponse, groupsResponse] = await Promise.all([
        fetch('/api/sites'),
        fetch('/api/deploy-groups'),
      ]);
      if (sitesResponse.ok) this.sites = await sitesResponse.json();
      if (groupsResponse.ok) this.groups = await groupsResponse.json();
    } catch (error) {
      console.error('Failed to load sites:', error);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  handleSiteCreated() {
    this.showModal = false;
    this.loadSites();
  }

  handleSearch(query: string) {
    this.searchQuery = query;
    this.updateSitesListOnly();
  }

  setStatusFilter(filter: StatusFilter) {
    this.statusFilter = filter;
    this.querySelectorAll<HTMLElement>('.filter-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === filter);
    });
    this.updateSitesListOnly();
  }

  updateSitesListOnly() {
    const sitesList = this.querySelector<HTMLElement>('.sites-list');
    if (sitesList) {
      sitesList.innerHTML = this.renderContent(this.getDomain());
    }

    const filterCount = this.querySelector<HTMLElement>('.sites-filter-count');
    if (filterCount) {
      const isFiltered = Boolean(this.searchQuery) || this.statusFilter !== 'all';
      filterCount.textContent = `Showing ${this.filteredSites.length} of ${this.sites.length} sites`;
      filterCount.classList.toggle('is-hidden', !isFiltered);
    }
  }

  toggleModal() {
    this.showModal = !this.showModal;
    this.render();
  }

  openGroupModal(group: DeployGroup | null = null) {
    this.editingGroup = group;
    this.render();
  }

  async saveGroup() {
    const name = (this.querySelector('#group-name') as HTMLInputElement)?.value.trim();
    const siteIds = Array.from(this.querySelectorAll<HTMLInputElement>('[data-group-site]:checked'))
      .map(input => input.value);
    if (!name) {
      showToast('Group name is required', 'error');
      return;
    }

    const group = this.editingGroup;
    const isEditing = Boolean(group?.id);
    const response = await fetch(isEditing ? `/api/deploy-groups/${group!.id}` : '/api/deploy-groups', {
      method: isEditing ? 'PATCH' : 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, site_ids: siteIds }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      showToast(body.error || 'Failed to save deploy group', 'error');
      return;
    }

    showToast(`Deploy group ${isEditing ? 'updated' : 'created'}`, 'success');
    this.editingGroup = null;
    await this.loadSites();
  }

  async deployGroup(group: DeployGroup) {
    const response = await fetch(`/api/deploy-groups/${group.id}/deploy`, {
      method: 'POST',
      credentials: 'include',
    });
    if (response.ok) {
      showToast(`Deploying ${group.sites.length} sites in ${group.name}`, 'success');
      window.dispatchEvent(new CustomEvent('site-updated'));
    } else {
      const body = await response.json().catch(() => ({}));
      showToast(body.error || 'Failed to deploy group', 'error');
    }
  }

  async deleteGroup(group: DeployGroup) {
    const confirmed = await showConfirm(
      'Delete Deploy Group',
      `Delete deploy group "${group.name}"?`,
      { confirmText: 'Delete', destructive: true }
    );
    if (!confirmed) return;

    const response = await fetch(`/api/deploy-groups/${group.id}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    if (!response.ok) {
      showToast('Failed to delete deploy group', 'error');
      return;
    }
    showToast(`Deleted ${group.name}`, 'success');
    await this.loadSites();
  }

  get filteredSites(): Site[] {
    let list = this.sites;

    if (this.statusFilter === 'running') {
      list = list.filter((s) => s.status === 'running' || s.status === 'building');
    } else if (this.statusFilter === 'sleeping') {
      list = list.filter((s) => s.status === 'sleeping');
    } else if (this.statusFilter === 'other') {
      list = list.filter((s) => s.status === 'error' || s.status === 'stopped');
    }

    if (!this.searchQuery) return list;
    const query = this.searchQuery.toLowerCase();
    return list.filter(site =>
      site.name.toLowerCase().includes(query) ||
      site.subdomain?.toLowerCase().includes(query) ||
      site.gitUrl?.toLowerCase().includes(query) ||
      site.git_url?.toLowerCase().includes(query)
    );
  }

  getDomain(): string {
    return window.location.hostname.split('.').slice(-2).join('.');
  }

  render() {
    const domain = this.getDomain();
    const visibleCount = this.filteredSites.length;
    const liveCount = this.sites.filter((s) => s.status === 'running').length;
    const buildingCount = this.sites.filter((s) => s.status === 'building').length;
    const sleepingCount = this.sites.filter((s) => s.status === 'sleeping').length;
    const issueCount = this.sites.filter((s) => s.status === 'error' || s.status === 'stopped').length;
    const isFiltered = Boolean(this.searchQuery) || this.statusFilter !== 'all';

    this.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Sites</h1>
          <p class="page-subtitle">Manage your deployed services, resource usage, and deploy groups.</p>
        </div>
        <button class="btn btn-primary" id="new-site-btn">${ICON_PLUS}<span>New Site</span></button>
      </div>

      <div class="kpi-strip" aria-label="Site overview">
        <div class="kpi-card">
          <span class="kpi-label">Total sites</span>
          <span class="kpi-value">${this.sites.length}</span>
          <span class="kpi-sub">${this.groups.length} deploy group${this.groups.length === 1 ? '' : 's'}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Live</span>
          <span class="kpi-value kpi-value--running">${liveCount}</span>
          <span class="kpi-sub">${buildingCount > 0 ? `${buildingCount} building now` : 'Running containers'}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Sleeping</span>
          <span class="kpi-value">${sleepingCount}</span>
          <span class="kpi-sub">Wake on first request</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Stopped / Failed</span>
          <span class="kpi-value ${issueCount > 0 ? 'kpi-value--error' : ''}">${issueCount}</span>
          <span class="kpi-sub">${issueCount > 0 ? 'Needs attention' : 'Everything healthy'}</span>
        </div>
      </div>

      <section class="panel" aria-label="Sites">
        <div class="panel-header">
          <div class="panel-title-group">
            <h2 class="panel-title">All Sites</h2>
            <span class="count-pill">${this.sites.length}</span>
          </div>
          <div class="site-list-tools">
            <div class="filter-pills" role="group" aria-label="Filter by status">
              <button type="button" class="filter-pill ${this.statusFilter === 'all' ? 'active' : ''}" data-filter="all">All</button>
              <button type="button" class="filter-pill ${this.statusFilter === 'running' ? 'active' : ''}" data-filter="running">Live</button>
              <button type="button" class="filter-pill ${this.statusFilter === 'sleeping' ? 'active' : ''}" data-filter="sleeping">Sleeping</button>
              <button type="button" class="filter-pill ${this.statusFilter === 'other' ? 'active' : ''}" data-filter="other">Issues</button>
            </div>
            <div class="search-wrap">
              ${ICON_SEARCH}
              <input
                type="search"
                class="search-input"
                placeholder="Search sites..."
                aria-label="Search sites"
                id="search-input"
                value="${this.escapeAttribute(this.searchQuery)}"
              />
            </div>
          </div>
        </div>

        <div class="sites-table-scroll">
          <div class="sites-table">
            <div class="sites-table-header" aria-hidden="true">
              <span>Site</span>
              <span>Status</span>
              <span>CPU</span>
              <span>Memory</span>
              <span>Last deploy</span>
              <span class="sites-table-header-actions">Actions</span>
            </div>
            <div class="sites-list">
              ${this.renderContent(domain)}
            </div>
          </div>
        </div>
      </section>

      <p class="sites-filter-count ${isFiltered ? '' : 'is-hidden'}">Showing ${visibleCount} of ${this.sites.length} sites</p>

      ${this.renderGroups()}

      ${this.showModal ? '<deploy-new-site-modal></deploy-new-site-modal>' : ''}
      ${this.editingGroup !== null ? this.renderGroupModal() : ''}
    `;

    // Attach event listeners
    this.querySelector('#new-site-btn')?.addEventListener('click', () => this.toggleModal());
    this.querySelector('#new-group-btn')?.addEventListener('click', () => this.openGroupModal({ id: '', name: '', sites: [] }));

    this.querySelectorAll<HTMLElement>('.filter-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        const filter = pill.dataset.filter as StatusFilter;
        if (filter) this.setStatusFilter(filter);
      });
    });

    this.querySelectorAll<HTMLElement>('[data-group-deploy]').forEach(button => {
      button.addEventListener('click', () => {
        const group = this.groups.find(item => item.id === button.dataset.groupDeploy);
        if (group) void this.deployGroup(group);
      });
    });
    this.querySelectorAll<HTMLElement>('[data-group-edit]').forEach(button => {
      button.addEventListener('click', () => {
        const group = this.groups.find(item => item.id === button.dataset.groupEdit);
        if (group) this.openGroupModal(group);
      });
    });
    this.querySelectorAll<HTMLElement>('[data-group-delete]').forEach(button => {
      button.addEventListener('click', () => {
        const group = this.groups.find(item => item.id === button.dataset.groupDelete);
        if (group) void this.deleteGroup(group);
      });
    });
    this.querySelector('#save-group-btn')?.addEventListener('click', () => void this.saveGroup());
    this.querySelectorAll('#close-group-modal, #cancel-group-btn').forEach(button => {
      button.addEventListener('click', () => {
        this.editingGroup = null;
        this.render();
      });
    });
    this.querySelector('#group-modal-overlay')?.addEventListener('click', event => {
      if (event.target === event.currentTarget) {
        this.editingGroup = null;
        this.render();
      }
    });

    const searchInput = this.querySelector('#search-input') as HTMLInputElement;
    searchInput?.addEventListener('input', (e) => {
      this.handleSearch((e.target as HTMLInputElement).value);
    });

    const modal = this.querySelector('deploy-new-site-modal');
    if (modal) {
      modal.addEventListener('close', () => {
        this.showModal = false;
        this.render();
      });
    }
  }

  renderContent(domain: string): string {
    if (this.loading) {
      return `
        <div class="sites-empty">
          <p>Loading sites…</p>
        </div>
      `;
    }

    const sites = this.filteredSites;

    if (sites.length === 0) {
      const isFiltered = Boolean(this.searchQuery) || this.statusFilter !== 'all';
      return `
        <div class="sites-empty">
          <p class="sites-empty-title">${isFiltered ? 'No matching sites' : 'No sites yet'}</p>
          <p>${isFiltered ? 'Try adjusting your search or status filter.' : 'Click New Site above to deploy a repo or Docker Compose stack.'}</p>
        </div>
      `;
    }

    return sites.map(site => `
      <deploy-site-card
        site-id="${site.id}"
        name="${this.escapeAttribute(site.name)}"
        status="${site.status}"
        visibility="${site.visibility || 'public'}"
        git-url="${this.escapeAttribute(site.gitUrl || site.git_url || '')}"
        subdomain="${this.escapeAttribute(site.subdomain || site.name)}"
        domain="${this.escapeAttribute(domain)}"
        persistent-storage="${site.persistent_storage || 0}"
        cpu-pct="${site.cpu_pct ?? ''}"
        mem-pct="${site.mem_pct ?? ''}"
        last-deployed-at="${site.last_deployed_at || ''}"
      ></deploy-site-card>
    `).join('');
  }

  renderGroups(): string {
    return `
      <section class="panel" style="margin-top: var(--space-5);" aria-label="Deploy groups">
        <div class="panel-header">
          <div class="panel-title-group">
            <h2 class="panel-title">Deploy Groups</h2>
            <span class="count-pill">${this.groups.length}</span>
          </div>
          <button class="btn btn-sm" id="new-group-btn">${ICON_PLUS}<span>New Group</span></button>
        </div>
        <div class="deploy-groups-list">
          ${this.groups.length === 0
            ? '<p class="deploy-groups-empty">No deploy groups yet. Group related sites to build once and roll out together.</p>'
            : this.groups.map(group => `
              <div class="deploy-group-row">
                <span class="deploy-group-name">${this.escapeHtml(group.name)}</span>
                <div class="deploy-group-sites">${group.sites.length
                  ? group.sites.map(site => `
                      <span class="group-site-chip">
                        <span class="group-site-chip-dot group-site-chip-dot--${site.status}" aria-hidden="true"></span>
                        ${this.escapeHtml(site.name)}
                      </span>
                    `).join('')
                  : '<span class="text-muted">No sites assigned</span>'}</div>
                <div class="deploy-group-actions">
                  <button class="btn btn-sm" data-group-deploy="${group.id}" ${group.sites.length === 0 ? 'disabled' : ''}>Deploy all</button>
                  <button class="btn btn-sm btn-ghost" data-group-edit="${group.id}">Edit</button>
                  <button class="btn btn-sm btn-ghost btn-danger" data-group-delete="${group.id}">Delete</button>
                </div>
              </div>
            `).join('')}
        </div>
      </section>
    `;
  }

  renderGroupModal(): string {
    const group = this.editingGroup!;
    const selected = new Set(group.sites.map(site => site.id));
    return `
      <div class="modal-backdrop" id="group-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="group-modal-title">
        <div class="modal">
          <div class="modal-header">
            <h2 class="modal-title" id="group-modal-title">${group.id ? 'Edit' : 'New'} Deploy Group</h2>
            <button class="modal-close" id="close-group-modal" aria-label="Close">&times;</button>
          </div>
          <div class="modal-body">
            <div class="form-group">
              <label class="form-label" for="group-name">Name</label>
              <input class="form-input" id="group-name" value="${this.escapeAttribute(group.name)}" placeholder="e.g. Production instances" autofocus>
            </div>
            <fieldset class="deploy-group-site-picker">
              <legend>Sites</legend>
              ${this.sites.length
                ? this.sites.map(site => `
                  <label class="form-checkbox">
                    <input type="checkbox" data-group-site value="${site.id}" ${selected.has(site.id) ? 'checked' : ''}>
                    <span>${this.escapeHtml(site.name)}</span>
                    <span class="deploy-group-site-status">${site.status}</span>
                  </label>
                `).join('')
                : '<p class="text-muted">No sites available</p>'}
            </fieldset>
          </div>
          <div class="modal-footer">
            <button class="btn" id="cancel-group-btn">Cancel</button>
            <button class="btn btn-primary" id="save-group-btn">Save Group</button>
          </div>
        </div>
      </div>
    `;
  }

  escapeHtml(value: string): string {
    const element = document.createElement('div');
    element.textContent = value;
    return element.innerHTML;
  }

  escapeAttribute(value: string): string {
    return this.escapeHtml(value).replace(/"/g, '&quot;');
  }
}

customElements.define('deploy-sites', DeploySites);
