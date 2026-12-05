/**
 * 内置组件登记处。
 *
 * 加一个组件：在本目录建一个文件（导出 `xxxWidget: WidgetDefinition`），
 * 再在这里 import + `registerWidget`。画布不需要知道这件事。
 */
import { registerWidget } from "../registry";

import { blankWidget } from "./BlankWidget";
import { editEntryWidget } from "./EditEntryWidget";

let registered = false;

/** 幂等：首页反复进出、HMR 重跑都只登记一次（重复注册只会打一条警告）。 */
export function registerBuiltinWidgets(): void {
  if (registered) return;
  registered = true;
  registerWidget(blankWidget);
  registerWidget(editEntryWidget);
}
