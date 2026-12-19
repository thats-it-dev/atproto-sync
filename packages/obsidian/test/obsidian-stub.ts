/**
 * Runtime stand-in for the `obsidian` package (which ships types only) so
 * src/* modules can be unit-tested in Node/Vitest.
 */
export class TAbstractFile {
  path = '';
}
export class TFile extends TAbstractFile {
  basename = '';
  extension = '';
  stat = { mtime: 0, size: 0, ctime: 0 };
}
export class TFolder extends TAbstractFile {
  isRoot(): boolean {
    return this.path === '/' || this.path === '';
  }
}
export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
}

export const notices: string[] = [];

export class Notice {
  message: string;
  hidden = false;
  constructor(message: string, _timeout?: number) {
    this.message = message;
    notices.push(message);
  }
  setMessage(message: string): this {
    this.message = message;
    return this;
  }
  hide(): void {
    this.hidden = true;
  }
}

export class Modal {
  app: unknown;
  contentEl: Record<string, unknown> = {
    empty() {},
    addClass() {},
    createEl() {
      return { addEventListener() {}, setAttr() {}, createEl() { return {}; } };
    },
  };
  opened = false;
  closed = false;
  constructor(app: unknown) {
    this.app = app;
  }
  open(): void {
    this.opened = true;
  }
  close(): void {
    this.closed = true;
  }
}

export class Setting {
  constructor(_containerEl: unknown) {}
  setName(_name: string): this { return this; }
  setDesc(_desc: string): this { return this; }
  addText(_cb: (t: unknown) => unknown): this { return this; }
  addButton(_cb: (b: unknown) => unknown): this { return this; }
  addDropdown(_cb: (d: unknown) => unknown): this { return this; }
}

export class Plugin {
  app: unknown;
  constructor(app: unknown = {}) {
    this.app = app;
  }
  addStatusBarItem(): Record<string, unknown> {
    return { addClass() {}, addEventListener() {}, setAttr() {}, querySelector() { return null; } };
  }
  addSettingTab(_tab: unknown): void {}
  addCommand(_cmd: unknown): void {}
  registerEvent(_ref: unknown): void {}
  registerDomEvent(_el: unknown, _type: string, _cb: unknown): void {}
  registerObsidianProtocolHandler(_action: string, _handler: unknown): void {}
  registerInterval(id: number): number { return id; }
}

export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  constructor(app: unknown, plugin: unknown) {
    this.app = app;
    this.plugin = plugin;
  }
  update(): void {}
  hide(): void {}
}

export const Platform = {
  isMobileApp: false,
  isDesktopApp: true,
};

export function setIcon(_el: unknown, _icon: string): void {}

export async function requestUrl(_request: unknown): Promise<unknown> {
  throw new Error('requestUrl stub not mocked');
}
