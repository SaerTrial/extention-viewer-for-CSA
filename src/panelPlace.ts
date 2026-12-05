// The editor group the Inspector panel opens in. VS Code numbers its editor
// groups 1 to 9 from the left (ViewColumn.One ...); -1 is the active group
// (ViewColumn.Active). No vscode import here, so the tests can read it.

/** globalState key: the editor group the panel was in last. */
export const PANEL_GROUP_KEY = 'csaInspector.panelGroup';

/** vscode.ViewColumn.Active: the group of the editor the command was run from. */
export const ACTIVE_GROUP = -1;

/** What is kept between windows (vscode.Memento). */
export interface Memory {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** The group a new panel opens in: the one the user had it in last, or the code's own group the first time. */
export function panelGroup(memory: Memory | undefined): number {
  const group = memory?.get<unknown>(PANEL_GROUP_KEY);
  return typeof group === 'number' && Number.isInteger(group) && group >= 1 && group <= 9 ? group : ACTIVE_GROUP;
}

/** Keep the group the panel is in now. VS Code has none for it while it is not placed yet: nothing changes then. */
export function rememberPanelGroup(memory: Memory | undefined, group: number | undefined): void {
  if (memory && typeof group === 'number' && group >= 1 && group !== memory.get<unknown>(PANEL_GROUP_KEY)) {
    void memory.update(PANEL_GROUP_KEY, group);
  }
}
