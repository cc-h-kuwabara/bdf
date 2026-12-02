import * as vscode from 'vscode';
import * as path from 'path';
import { BdfConverter, PasswordRequiredError } from './converter.js';
import { getThemeForExtension, setThemeForExtension } from './associationManager.js';
import type { HostToWebviewMessage, WebviewToHostMessage } from './types.js';

/**
 * CustomEditor と WebviewPanel で共通利用するプレビューライフサイクル・メッセージ管理コントローラ
 */
export class PreviewController implements vscode.Disposable {
  private currentPassword?: string;
  private readonly disposables: vscode.Disposable[] = [];
  private activeLoadCts?: vscode.CancellationTokenSource;
  private reloadTimer?: ReturnType<typeof setTimeout>;
  private loadSerial = 0;

  constructor(
    private readonly webviewPanel: vscode.WebviewPanel,
    private readonly uri: vscode.Uri,
    private readonly converter: BdfConverter,
    private readonly token?: vscode.CancellationToken
  ) {
    const webview = this.webviewPanel.webview;

    this.disposables.push(
      webview.onDidReceiveMessage((msg) => this.handleMessage(msg)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('bdf.theme')) {
          const theme = getThemeForExtension(this.uri.fsPath);
          this.post({ type: 'setTheme', theme });
        }
      }),
      this.webviewPanel.onDidChangeViewState((e) => {
        if (e.webviewPanel.active) {
          this.post({ type: 'focus' });
        }
      })
    );
  }

  public post(msg: HostToWebviewMessage): void {
    this.webviewPanel.webview.postMessage(msg);
  }

  public scheduleReload(delayMs = 150): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      void this.loadAndSend();
    }, delayMs);
  }

  public async loadAndSend(retryPassword = false): Promise<void> {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    this.activeLoadCts?.cancel();
    this.activeLoadCts?.dispose();
    const cts = new vscode.CancellationTokenSource();
    this.activeLoadCts = cts;
    const outerSub = this.token?.onCancellationRequested(() => cts.cancel());
    const serial = ++this.loadSerial;

    const fileName = path.basename(this.uri.fsPath);
    this.post({
      type: 'loading',
      filename: fileName,
      message: `Converting and loading ${fileName}...`
    });

    try {
      const result = await this.converter.loadOrConvert(this.uri, this.currentPassword, cts.token);
      if (serial !== this.loadSerial || cts.token.isCancellationRequested) return;
      const cfg = vscode.workspace.getConfiguration('bdf');

      if (result.kind === 'text') {
        this.post({
          type: 'openText',
          content: result.content,
          filename: fileName,
          theme: 'auto',
          truncated: result.truncated,
          isBinary: result.isBinary,
          totalBytes: result.totalBytes,
          shownBytes: result.shownBytes
        });
      } else {
        const theme = getThemeForExtension(this.uri.fsPath);
        const defaultLayout = cfg.get<string>('defaultLayout', 'single');
        const defaultZoom = cfg.get<number>('defaultZoom', 1.0);
        const buf =
          result.data.byteOffset === 0 &&
          result.data.byteLength === result.data.buffer.byteLength &&
          result.data.buffer instanceof ArrayBuffer
            ? result.data.buffer
            : (result.data.buffer.slice(
                result.data.byteOffset,
                result.data.byteOffset + result.data.byteLength
              ) as ArrayBuffer);
        this.post({
          type: 'open',
          buffer: buf,
          filename: fileName,
          theme,
          defaultLayout,
          defaultZoom
        });
      }

      if (this.webviewPanel.active) {
        this.post({ type: 'focus' });
      }
    } catch (err: any) {
      if (
        serial !== this.loadSerial ||
        cts.token.isCancellationRequested ||
        err instanceof vscode.CancellationError
      ) {
        return;
      }
      if (err instanceof PasswordRequiredError || err.name === 'PasswordRequiredError') {
        const prompt = retryPassword
          ? 'Incorrect password. Please try again:'
          : 'This file is password-protected. Please enter the password:';
        const retried = await this.promptPasswordAndReload(prompt);
        if (retried) return;
      }

      this.post({
        type: 'error',
        message: err?.message || String(err)
      });
    } finally {
      outerSub?.dispose();
      if (this.activeLoadCts === cts) {
        this.activeLoadCts = undefined;
      }
      cts.dispose();
    }
  }

  private async promptPasswordAndReload(prompt: string): Promise<boolean> {
    const input = await vscode.window.showInputBox({
      prompt,
      password: true,
      ignoreFocusOut: true
    });
    if (input !== undefined) {
      this.currentPassword = input;
      await this.loadAndSend(true);
      return true;
    }
    return false;
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.loadAndSend();
        break;
      case 'error':
        vscode.window.showErrorMessage(`BDF Preview Error: ${msg.message}`);
        break;
      case 'themeChanged':
        await setThemeForExtension(this.uri.fsPath, msg.theme);
        break;
      case 'requestPassword':
        await this.promptPasswordAndReload('Please enter the document password:');
        break;
      case 'close':
        this.webviewPanel.dispose();
        break;
    }
  }

  public dispose(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    this.activeLoadCts?.cancel();
    this.activeLoadCts?.dispose();
    this.activeLoadCts = undefined;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
