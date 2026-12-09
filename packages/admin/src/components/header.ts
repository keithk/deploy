// ABOUTME: Top navigation header for the Deploy admin dashboard.
// ABOUTME: Provides branding, route navigation with keyboard shortcuts, theme toggle, and sign-out.

import { router } from '../router.js';

interface Settings {
  domain?: string;
}

type Theme = 'light' | 'dark';

// Nav destinations, keyed by the digit that jumps to them (⌘/Ctrl + digit).
const NAV_SHORTCUTS: Record<string, string> = {
  '1': '/',
  '2': '/deployments',
  '3': '/actions',
  '4': '/server',
  '5': '/settings',
};

const ICON_SITES = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="4.5" rx="1"/><rect x="2" y="9" width="12" height="4.5" rx="1"/><circle cx="4.5" cy="4.75" r="0.6" fill="currentColor" stroke="none"/><circle cx="4.5" cy="11.25" r="0.6" fill="currentColor" stroke="none"/></svg>`;

const ICON_DEPLOYS = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.5V3.5"/><path d="M4.5 7L8 3.5L11.5 7"/><path d="M3 13.5h10"/></svg>`;

const ICON_ACTIONS = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2L3.5 9H8l-1 5 5.5-7H8l1-5z"/></svg>`;

const ICON_SERVER = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 10.5h2.5l1.5-5 2.5 7 1.5-4 1.2 2H14"/></svg>`;

const ICON_SETTINGS = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.25"/><path d="M13.2 9.9a1.2 1.2 0 0 0 .24 1.32l.04.04a1.45 1.45 0 1 1-2.05 2.05l-.04-.04a1.2 1.2 0 0 0-1.32-.24 1.2 1.2 0 0 0-.73 1.1v.12a1.45 1.45 0 1 1-2.9 0v-.06a1.2 1.2 0 0 0-.78-1.1 1.2 1.2 0 0 0-1.32.24l-.04.04a1.45 1.45 0 1 1-2.05-2.05l.04-.04a1.2 1.2 0 0 0 .24-1.32 1.2 1.2 0 0 0-1.1-.73h-.12a1.45 1.45 0 1 1 0-2.9h.06a1.2 1.2 0 0 0 1.1-.78 1.2 1.2 0 0 0-.24-1.32l-.04-.04a1.45 1.45 0 1 1 2.05-2.05l.04.04a1.2 1.2 0 0 0 1.32.24h.05a1.2 1.2 0 0 0 .73-1.1v-.12a1.45 1.45 0 1 1 2.9 0v.06a1.2 1.2 0 0 0 .73 1.1 1.2 1.2 0 0 0 1.32-.24l.04-.04a1.45 1.45 0 1 1 2.05 2.05l-.04.04a1.2 1.2 0 0 0-.24 1.32v.05a1.2 1.2 0 0 0 1.1.73h.12a1.45 1.45 0 1 1 0 2.9h-.06a1.2 1.2 0 0 0-1.1.73z"/></svg>`;

const ICON_SUN = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="2.75"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06"/></svg>`;

const ICON_MOON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.5 5.5 0 1 0 7 7z"/></svg>`;

const ICON_LOGOUT = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 13.5H3.5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1H6"/><path d="M10.5 11l3-3-3-3"/><path d="M13.5 8H6"/></svg>`;

const BRAND_MARK = `<svg class="header-logo" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#171316"/><path fill="#e84488" fill-rule="evenodd" d="M7 14h4v-4h7V5h5v22H7V14Zm4 3v6h7v-6h-7Z"/><path fill="#45d7e8" d="M23 5h4v4h-4z"/></svg>`;

class DeployHeader extends HTMLElement {
  private domain: string = '';
  private theme: Theme = 'dark';
  private handleShortcut = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const path = NAV_SHORTCUTS[e.key];
    if (!path) return;
    e.preventDefault();
    router.navigate(path);
  };

  connectedCallback() {
    this.theme = this.resolveInitialTheme();
    this.applyTheme();
    this.render();
    this.loadSettings();

    document.addEventListener('keydown', this.handleShortcut);
  }

  disconnectedCallback() {
    document.removeEventListener('keydown', this.handleShortcut);
  }

  resolveInitialTheme(): Theme {
    const stored = localStorage.getItem('theme');
    if (stored === 'dark' || stored === 'light') return stored;
    const current = document.documentElement.getAttribute('data-theme');
    if (current === 'dark' || current === 'light') return current;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  applyTheme() {
    document.documentElement.setAttribute('data-theme', this.theme);
  }

  toggleTheme() {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', this.theme);
    this.applyTheme();
    this.render();
  }

  async loadSettings() {
    try {
      const response = await fetch('/api/settings');
      if (response.ok) {
        const settings: Settings = await response.json();
        this.domain = settings.domain || window.location.hostname;
        this.render();
      }
    } catch (error) {
      console.error('Failed to load settings:', error);
      this.domain = window.location.hostname;
      this.render();
    }
  }

  getCurrentPath(): string {
    return window.location.pathname;
  }

  render() {
    const path = this.getCurrentPath();
    const isSites = path === '/' || path.startsWith('/sites/');
    const nextThemeLabel = this.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';

    this.innerHTML = `
      <header class="app-header">
        <div class="header-inner">
          <a href="/" class="header-brand" data-route aria-label="Deploy home">
            ${BRAND_MARK}
            <span class="header-brand-text">
              <span class="header-brand-name">deploy</span>
              <span class="header-brand-domain">${this.domain || window.location.hostname}</span>
            </span>
          </a>
          <nav class="header-nav" aria-label="Primary navigation">
            <a href="/" class="nav-link ${isSites ? 'active' : ''}" data-route title="Sites (⌘1)">${ICON_SITES}<span>Sites</span></a>
            <a href="/deployments" class="nav-link ${path === '/deployments' ? 'active' : ''}" data-route title="Deployments (⌘2)">${ICON_DEPLOYS}<span>Deployments</span></a>
            <a href="/actions" class="nav-link ${path === '/actions' ? 'active' : ''}" data-route title="Actions (⌘3)">${ICON_ACTIONS}<span>Actions</span></a>
            <a href="/server" class="nav-link ${path === '/server' ? 'active' : ''}" data-route title="Server (⌘4)">${ICON_SERVER}<span>Server</span></a>
            <a href="/settings" class="nav-link ${path === '/settings' ? 'active' : ''}" data-route title="Settings (⌘5)">${ICON_SETTINGS}<span>Settings</span></a>
          </nav>
          <div class="header-right">
            <button class="header-icon-btn header-icon-btn--square" id="theme-btn" aria-label="${nextThemeLabel}" title="${nextThemeLabel}">
              ${this.theme === 'dark' ? ICON_SUN : ICON_MOON}
            </button>
            <button class="header-icon-btn" id="sign-out-btn" title="Sign out">
              ${ICON_LOGOUT}<span class="header-signout-label">Sign out</span>
            </button>
          </div>
        </div>
      </header>
    `;

    this.querySelector('#theme-btn')?.addEventListener('click', () => this.toggleTheme());

    this.querySelector('#sign-out-btn')?.addEventListener('click', async () => {
      try {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
        window.location.href = '/login';
      } catch (error) {
        console.error('Logout failed:', error);
      }
    });
  }
}

customElements.define('deploy-header', DeployHeader);
