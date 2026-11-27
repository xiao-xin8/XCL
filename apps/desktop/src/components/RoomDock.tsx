/**
 * 联机房间的悬浮球。
 *
 * 在房间里点左上角返回、或者切到别的页签，都不算退房 —— 会话还在跑、
 * 人还在房里，只是不看那个页面了。这时右下角留一颗球，点一下回房间页。
 * 真正离开房间只有一条路：房间页里的「退出房间」。
 *
 * 房间页正开着的时候不摆球：那里本来就是房间，多一颗只会盖住按钮。
 */
import SportsEsportsOutlined from "@mui/icons-material/SportsEsportsOutlined";

import { FloatingBall } from "./FloatingStack";
import { navigateTo } from "../lib/appNav";
import {
  setRoomCollapsed,
  useConnectSession,
  useRoomPageVisible,
} from "../lib/connectStore";
import { sessionActive } from "./connect/types";

export default function RoomDock() {
  const session = useConnectSession();
  const roomVisible = useRoomPageVisible();

  // 只有真的在房间里才留球；失败 / 空闲状态没有「回去」的意义
  const running = sessionActive(session);
  const name = session?.room ?? "联机房间";

  return (
    <FloatingBall
      show={running && !roomVisible}
      label={`回到房间：${name}`}
      onClick={() => {
        // 先收起「暂时不看房间页」这个标志，再切页签：
        // 停在本页大厅时点球，页签没变化、不会重新挂载，只靠它把房间页叫回来
        setRoomCollapsed(false);
        navigateTo("connect");
      }}
    >
      <SportsEsportsOutlined sx={{ fontSize: 22 }} />
    </FloatingBall>
  );
}
