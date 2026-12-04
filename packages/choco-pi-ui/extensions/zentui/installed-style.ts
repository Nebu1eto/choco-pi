export class InstalledStyle {
  readonly #install: () => () => void;
  #cleanup: () => void = () => {};
  #installed = false;

  constructor(install: () => () => void) {
    this.#install = install;
  }

  reconcile(enabled: boolean): void {
    if (enabled) this.install();
    else this.uninstall();
  }

  install(): void {
    if (this.#installed) return;
    try {
      this.#cleanup = this.#install();
      this.#installed = true;
    } catch {
      this.#cleanup = () => {};
      this.#installed = false;
    }
  }

  uninstall(): void {
    try {
      this.#cleanup();
    } catch {
    } finally {
      this.#cleanup = () => {};
      this.#installed = false;
    }
  }
}
