/**
 * An external link styled as a call-to-action button. It must be a real
 * anchor: mobile WebViews only hand a URL to the system browser from a
 * genuine user tap on a real link — programmatic window.open is ignored.
 */
import { setIcon } from 'obsidian';

/** Return true only for valid http: or https: URLs. */
export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * setIcon with a fallback: newer Lucide names (cloud-sync, cloud-check,
 * cloud-alert) may be absent from older Obsidian builds, which render nothing.
 */
export function setIconWithFallback(el: HTMLElement, icon: string, fallback: string): void {
  setIcon(el, icon);
  if (!el.querySelector('svg')) setIcon(el, fallback);
}

/** Spinner + label row (styles in styles.css). */
export function createBusyRow(parent: HTMLElement, text: string): HTMLElement {
  const row = parent.createDiv({ cls: 'atproto-sync-busy-row' });
  row.createSpan({ cls: 'atproto-sync-spinner' });
  row.createSpan({ text });
  return row;
}

export function createLinkButton(parent: HTMLElement, url: string, label: string): HTMLAnchorElement {
  if (!isSafeHttpUrl(url)) {
    throw new Error(`Refusing to create link for unsafe URL: ${url}`);
  }
  const link = parent.createEl('a', { text: label, href: url, cls: 'atproto-sync-link-button' });
  link.setAttr('target', '_blank');
  link.setAttr('rel', 'noopener noreferrer');
  return link;
}

/** Open an external http(s) URL in a new window with noopener,noreferrer. */
export function openExternalUrl(url: string): void {
  if (!isSafeHttpUrl(url)) {
    throw new Error(`Refusing to open unsafe URL: ${url}`);
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
