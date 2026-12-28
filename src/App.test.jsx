// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import SecurityModal from './components/Authentication/SecurityModal';
import { eraseDiaryAndReset } from './services/authService';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
  });
}

if (!window.matchMedia) {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  });
}

if (typeof HTMLDialogElement !== 'undefined') {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
}

async function settle(ms = 25) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('App shell with cloud sync unconfigured', () => {
  let container;
  let root;

  beforeEach(async () => {
    // Make this test independent of the developer's .env.local configuration.
    vi.stubEnv('VITE_SUPABASE_URL', '');
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', '');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');

    await eraseDiaryAndReset();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });

    container.remove();
    vi.unstubAllEnvs();
  });

  it('keeps the local desk usable and opens the Cloud modal with setup guidance', async () => {
    await act(async () => {
      root.render(createElement(App));
    });

    await settle(40);

    expect(container.textContent).toContain('The Quiet Pages');
    expect(container.textContent).toContain('Local Only');

    const cloudButton = Array.from(
      container.querySelectorAll('button')
    ).find((btn) =>
      (btn.getAttribute('aria-label') || '').startsWith('Cloud account')
    );

    expect(cloudButton).toBeTruthy();

    await act(async () => {
      cloudButton.click();
    });

    await settle(30);

    const dialog = container.querySelector('dialog.qp-cloud-dialog');

    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain(
      'Cloud sync is not configured on this build'
    );
    expect(dialog.textContent).toContain(
      'The diary works fully offline'
    );
    expect(dialog.textContent).toContain('VITE_SUPABASE_URL');

    // Account is not signed in and local writing remains available behind the dialog.
    const tabs = Array.from(
      dialog.querySelectorAll('[role="tab"]')
    ).map((tab) => tab.textContent.trim());

    expect(tabs.some((label) => /Account/.test(label))).toBe(true);
    expect(tabs.some((label) => /Devices/.test(label))).toBe(true);
    expect(tabs.some((label) => /Conflicts/.test(label))).toBe(true);
  });
});

describe('SecurityModal Keys & Cloud tab', () => {
  let container;
  let root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });

    container.remove();
  });

  it('offers explicit v2 upgrade and master-key rotation', async () => {
    const onUpgradeToV2 = vi.fn(async () => ({
      ok: true,
      converted: 2,
    }));

    const onRotateMasterKey = vi.fn(async () => ({
      ok: true,
      generatedNewRecoveryKey: false,
    }));

    await act(async () => {
      root.render(
        createElement(SecurityModal, {
          isOpen: true,
          inactivityMinutes: 15,
          lockOnTabHide: true,
          onClose: vi.fn(),
          onChangePasscode: vi.fn(),
          onRotateRecoveryKey: vi.fn(),
          onUpdateInactivityMinutes: vi.fn(),
          onToggleLockOnTabHide: vi.fn(),
          onEraseDiary: vi.fn(),
          v1Count: 2,
          localEpoch: 0,
          onUpgradeToV2,
          onRotateMasterKey,
        })
      );
    });

    await settle(10);

    const keysTab = Array.from(
      container.querySelectorAll('[role="tab"]')
    ).find((tab) => /Keys & Cloud/.test(tab.textContent));

    expect(keysTab).toBeTruthy();

    await act(async () => {
      keysTab.click();
    });

    await settle(10);

    expect(container.textContent).toContain(
      'still use the legacy v1 format'
    );
    expect(container.textContent).toContain('Rotate Master Key');

    const upgradeBtn = Array.from(
      container.querySelectorAll('button')
    ).find((btn) => /Upgrade Pages to v2/.test(btn.textContent));

    expect(upgradeBtn).toBeTruthy();

    await act(async () => {
      upgradeBtn.click();
    });

    await settle(10);

    expect(onUpgradeToV2).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      'Upgraded 2 encrypted pages'
    );

    // Rotation form requires passcode and current recovery key by default.
    const form = container.querySelector('form');
    const passInput = container.querySelector(
      'input[type="password"]'
    );
    const recoveryInput = container.querySelector(
      'input[placeholder^="XXXX"]'
    );

    expect(passInput).toBeTruthy();
    expect(recoveryInput).toBeTruthy();

    void form;
  });
});