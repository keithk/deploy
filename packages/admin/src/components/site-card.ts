// ABOUTME: One row in the sites dashboard table.
// ABOUTME: Displays site identity, live status pill, resource meters, deploy recency, and quick actions.

import { showToast } from './toast.js';

class DeploySiteCard extends HTMLElement {
  static get observedAttributes() {
    return [
      'site-id',
      'name',
      'status',
      'subdomain',
      'domain',
      'cpu-pct',
      'mem-pct',
      'last-deployed-at',
    ];
  }

  get siteId(): string {
    return this.getAttribute('site-id') || '';
  }

  get siteName(): string {
    return this.getAttribute('name') || '';
  }

  get status(): string {
    return this.getAttribute('status') || 'stopped';
  }

  get subdomain(): string {
    return this.getAttribute('subdomain') || this.siteName;
  }

  get domain(): string {
    return this.getAttribute('domain') || '';
  }

  get cpuPercent(): number | null {
    return this.readPercent('cpu-pct');
  }

  get memoryPercent(): number | null {
    return this.readPercent('mem-pct');
  }

  connectedCallback() {
    this.render();
  }

  readPercent(attribute: string): number | null {
    const value = this.getAttribute(attribute);
    if (value === null || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : null;
  }

  statusLabel(): string {
    switch (this.status) {
      case 'running': return 'Live';
      case 'building': return 'Building';
      case 'sleeping': return 'Sleeping';
      case 'error': return 'Failed';
      default: return 'Stopped';
    }
  }

  renderMeter(value: number | null, kind: 'cpu' | 'mem'): string {
    if (value === null) {
      return '<span class="resource-meter-empty">—</span>';
    }

    const tone = value >= 90 ? 'high' : value >= 75 ? 'warn' : kind;
    return `
      <div class="resource-meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value.toFixed(1)}">
        <div class="resource-meter-track">
          <span class="resource-meter-fill resource-meter-fill--${tone}" style="width: ${Math.max(value, 2).toFixed(1)}%"></span>
        </div>
        <span class="resource-meter-value">${value.toFixed(1)}%</span>
      </div>
    `;
  }

  formatLastDeployment(): string {
    const value = this.getAttribute('last-deployed-at');
    if (!value) return 'Never';
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1_000));
    if (elapsedSeconds < 60) return `${elapsedSeconds}s ago`;
    if (elapsedSeconds < 3_600) return `${Math.floor(elapsedSeconds / 60)}m ago`;
    if (elapsedSeconds < 86_400) return `${Math.floor(elapsedSeconds / 3_600)}h ago`;
    return `${Math.floor(elapsedSeconds / 86_400)}d ago`;
  }

  escapeHtml(text: string): string {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  async handleRedeploy() {
    try {
      const response = await fetch(`/api/sites/${this.siteId}/deploy`, {
        method: 'POST',
        credentials: 'include',
      });

      if (response.ok) {
        showToast(`Deployment started for ${this.siteName}`, 'success');
        window.dispatchEvent(new CustomEvent('site-updated'));
      } else {
        const error = await response.json();
        showToast(`Failed to redeploy: ${error.message || 'Unknown error'}`, 'error');
      }
    } catch (error) {
      console.error('Redeploy failed:', error);
      showToast('Failed to redeploy site', 'error');
    }
  }

  render() {
    const isSleeping = this.status === 'sleeping';
    const host = this.domain ? `${this.subdomain}.${this.domain}` : this.subdomain;

    this.innerHTML = `
      <div class="site-row status-${this.status}${isSleeping ? ' site-row-sleeping' : ''}">
        <div class="site-identity">
          <a href="/sites/${this.siteId}" class="site-name" data-route>${this.escapeHtml(this.siteName)}</a>
          <span class="site-host">${this.escapeHtml(host)}</span>
        </div>
        <div>
          <span class="status-pill status-pill--${this.status}">
            <span class="status-dot" aria-hidden="true"></span>${this.statusLabel()}
          </span>
        </div>
        ${this.renderMeter(this.cpuPercent, 'cpu')}
        ${this.renderMeter(this.memoryPercent, 'mem')}
        <span class="site-last-deploy">${this.formatLastDeployment()}</span>
        <div class="site-actions">
          <a href="/sites/${this.siteId}?tab=build" class="btn btn-sm btn-ghost" data-route>Logs</a>
          <button class="btn btn-sm" id="redeploy-btn">Redeploy</button>
        </div>
      </div>
    `;

    this.querySelector('#redeploy-btn')?.addEventListener('click', () => void this.handleRedeploy());
  }
}

customElements.define('deploy-site-card', DeploySiteCard);
