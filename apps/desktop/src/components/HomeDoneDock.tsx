/**
 * 「完成编辑」的悬浮球。
 *
 * 挂在右下角的统一球队列（`FloatingStack`）里，和下载球、联机球一起往上堆。
 * 编辑态才出现，点一下 = 正式完成（退出编辑态，`exitEdit`）。
 *
 * 这是退出的唯一正式入口。面板右上角的叉只是「收起那张面板」，不是退出编辑。
 */
import CheckIcon from "@mui/icons-material/Check";

import { FloatingBall } from "./FloatingStack";
import { exitEdit, useHomeEdit } from "../lib/homeEdit";
import { useCurrentNav } from "../lib/appNav";

export default function HomeDoneDock() {
  const nav = useCurrentNav();
  const { editing } = useHomeEdit();
  // 只停在首页且处于编辑态时出现
  const show = nav === "home" && editing;

  return (
    <FloatingBall show={show} label="完成编辑" onClick={exitEdit}>
      <CheckIcon sx={{ fontSize: 22 }} />
    </FloatingBall>
  );
}
