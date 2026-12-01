import type { MenuItemConstructorOptions } from "electron";
import type { ContextMenuChoice, ContextMenuRequest } from "phoebe-agent/contracts";

/**
 * The items for one request. `choose` is what a click on an item calls; the
 * edit roles need no call, because the OS carries them out itself.
 */
export function contextMenuTemplate(
  request: ContextMenuRequest,
  choose: (choice: ContextMenuChoice) => void,
): MenuItemConstructorOptions[] {
  switch (request.kind) {
    case "edit":
      return [
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { type: "separator" },
        { role: "selectAll" },
      ];
    case "text":
      return [{ label: "Copy", enabled: request.selection !== "", click: () => choose("copy") }];
    case "console":
      return [
        { label: "Copy", enabled: request.selection !== "", click: () => choose("copy") },
        { label: "Copy line", enabled: request.line !== null, click: () => choose("copy-line") },
        {
          label: "Copy all lines",
          enabled: request.lines > 0,
          click: () => choose("copy-all"),
        },
        { type: "separator" },
        { label: "Select all", enabled: request.lines > 0, click: () => choose("select-all") },
      ];
    case "folder":
      return [
        { label: "Open folder", click: () => choose("open-folder") },
        { label: "Open in terminal", click: () => choose("open-terminal") },
      ];
  }
}
