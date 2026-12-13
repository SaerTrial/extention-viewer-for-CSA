// The CSA Reports view (Explorer): the reports of every TU analyzed as a whole,
// by a project run or by the Inspector's TU view, kept in
// .vscode/csa-inspector-reports.json (tuReports.ts). Files, then their reports;
// a report opens its location, and "Inspect function" opens the function its
// analysis starts in, in the Inspector.

import * as path from 'path';
import * as vscode from 'vscode';
import { BugReport } from './parsers';
import { ReportStore, TuResult, loadReports, summarizeStore } from './tuReports';

const FROM = { file: "the file's own list", project: 'the project defaults', setting: 'csaInspector.pathSensitiveCheckers' } as const;

export type ReportsNode =
  | { kind: 'file'; root: string; key: string; result: TuResult }
  | { kind: 'report'; root: string; key: string; result: TuResult; report: BugReport; index: number }
  | { kind: 'checker'; checker: string; items: { root: string; key: string; result: TuResult; report: BugReport; index: number }[] };

export class ReportsProvider implements vscode.TreeDataProvider<ReportsNode> {
  private changed = new vscode.EventEmitter<ReportsNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  /** 'file': files, then their reports; 'checker': checkers, then their reports. */
  groupBy: 'file' | 'checker' = 'file';
  /** Show only reports of these checkers (empty: all). */
  checkerFilter: string[] = [];
  view?: vscode.TreeView<ReportsNode>;

  constructor(private roots: () => string[]) {}

  refresh() {
    this.changed.fire(undefined);
    this.describe();
  }

  stores(): { root: string; store: ReportStore }[] {
    return this.roots().map((root) => ({ root, store: loadReports(root) }));
  }

  private keep = (r: BugReport) => !this.checkerFilter.length || this.checkerFilter.includes(r.checker ?? '?');

  private describe() {
    if (!this.view) {
      return;
    }
    let files = 0;
    let reports = 0;
    let failed = 0;
    for (const { store } of this.stores()) {
      const s = summarizeStore(store);
      files += s.files;
      failed += s.failed;
      reports += Object.values(store.files).reduce((n, r) => n + r.reports.filter(this.keep).length, 0);
    }
    this.view.description = files
      ? `${reports} report${reports === 1 ? '' : 's'} in ${files} TU${files === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}${this.checkerFilter.length ? ' (filtered)' : ''}`
      : '';
    // Without a TU the view's welcome (package.json viewsWelcome) has the buttons.
  }

  getTreeItem(n: ReportsNode): vscode.TreeItem {
    if (n.kind === 'file') {
      const shown = n.result.reports.filter(this.keep).length;
      const item = new vscode.TreeItem(path.basename(n.key), shown ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.resourceUri = vscode.Uri.file(path.join(n.root, n.key));
      const dir = path.dirname(n.key) === '.' ? '' : path.dirname(n.key);
      item.description = n.result.error ? `failed: ${n.result.error}` : [String(shown), dir].filter(Boolean).join(' · ');
      item.tooltip = new vscode.MarkdownString(
        `**${n.key}**\n\n${n.result.error ? `Failed: ${n.result.error}\n\n` : ''}${n.result.reports.length} report(s), analyzed ${new Date(n.result.analyzedAt).toLocaleString()} in ${(n.result.timeMs / 1000).toFixed(1)} s\n\nCheckers${n.result.checkersFrom ? ` (${FROM[n.result.checkersFrom]})` : ''}: \`${n.result.checkers.join(', ')}\``,
      );
      item.iconPath = new vscode.ThemeIcon(n.result.error ? 'error' : shown ? 'warning' : 'pass');
      // A click expands the row; opening the TU in the Inspector analyzes it again, so that is a button.
      item.contextValue = 'csaTu';
      return item;
    }
    if (n.kind === 'checker') {
      const item = new vscode.TreeItem(n.checker, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = String(n.items.length);
      item.iconPath = new vscode.ThemeIcon('symbol-event');
      return item;
    }
    const r = n.report;
    const item = new vscode.TreeItem(r.message, vscode.TreeItemCollapsibleState.None);
    const where = `${path.basename(r.file)}:${r.line}`;
    item.description = `${r.checker ?? ''} · ${where}${r.entry ? ` · ${r.entry}` : ''}`;
    item.tooltip = new vscode.MarkdownString(
      `**${r.message}**\n\n\`${r.checker ?? ''}\` at ${r.file}:${r.line}:${r.column}\n\n` +
        (r.function ? `In \`${r.function}\`` + (r.entry && r.entry !== r.function ? `, reached from \`${r.entry}\` (analysis starts there)` : '') + '\n\n' : '') +
        (r.path.length ? `Bug path: ${r.path.length} step(s)` : ''),
    );
    item.iconPath = new vscode.ThemeIcon('bug');
    item.contextValue = r.entry ? 'csaReport' : 'csaReportNoFn';
    item.command = { command: 'csaInspector.reports.reveal', title: 'Go to the report', arguments: [n] };
    return item;
  }

  getChildren(n?: ReportsNode): ReportsNode[] {
    if (!n) {
      const all = this.stores();
      if (this.groupBy === 'checker') {
        const by = new Map<string, ReportsNode & { kind: 'checker' }>();
        for (const { root, store } of all) {
          for (const [key, result] of Object.entries(store.files)) {
            result.reports.forEach((report, index) => {
              if (!this.keep(report)) {
                return;
              }
              const c = report.checker ?? '?';
              if (!by.has(c)) {
                by.set(c, { kind: 'checker', checker: c, items: [] });
              }
              by.get(c)!.items.push({ root, key, result, report, index });
            });
          }
        }
        return [...by.values()].sort((a, b) => b.items.length - a.items.length || a.checker.localeCompare(b.checker));
      }
      return all
        .flatMap(({ root, store }) => Object.entries(store.files).map(([key, result]) => ({ kind: 'file' as const, root, key, result })))
        .sort((a, b) => b.result.reports.filter(this.keep).length - a.result.reports.filter(this.keep).length || a.key.localeCompare(b.key));
    }
    if (n.kind === 'file') {
      return n.result.reports.map((report, index) => ({ kind: 'report' as const, root: n.root, key: n.key, result: n.result, report, index })).filter((x) => this.keep(x.report));
    }
    if (n.kind === 'checker') {
      return n.items.map((x) => ({ kind: 'report' as const, ...x }));
    }
    return [];
  }
}

/** The absolute file of a report (clang names it relative to the compile command's directory). */
export function reportFile(n: { result: TuResult; report: BugReport }): string {
  return path.resolve(n.result.cwd, n.report.file);
}
