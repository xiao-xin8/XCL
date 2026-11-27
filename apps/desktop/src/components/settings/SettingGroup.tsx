import type { ReactNode } from "react";
import { Box, Paper, Typography, alpha } from "@mui/material";
import { TYPE } from "../../type";

/**
 * 一组设置 = 一张卡片 = 一个动画块。
 *
 * 为什么用 `Paper`：`pageMotion` 会把「没有被块包住的 Paper」自动当成块，
 * 于是每张卡从上方 -16px 落下、相邻 +25ms —— 就是那种「一块一块掉下来」。
 * 标 `data-page-block` 也行，但没必要，这里用默认规则即可。
 *
 * 反过来：不要给外层滚动容器加 `data-page-block`，一标扫描就停，卡全不动。
 *
 * 标题条铺 `primary.light`（跟着强调色走，暗色模式下自动变深），卡片因此有了
 * 「分节」；行与行之间不再画分隔线 —— 行自己有 hover 底色，那条线只是噪音。
 */
export default function SettingGroup(props: {
  title: string;
  desc?: ReactNode;
  children: ReactNode;
  /** 危险区用淡红底纹，不描彩色边（全局约定：状态色只做底纹） */
  tone?: "default" | "danger";
}) {
  const { title, desc, children, tone = "default" } = props;
  const danger = tone === "danger";

  return (
    <Paper
      variant="outlined"
      sx={{
        overflow: "hidden",
        ...(danger
          ? {
              borderColor: (t) => alpha(t.palette.error.main, 0.35),
              bgcolor: (t) => alpha(t.palette.error.main, 0.07),
            }
          : {}),
      }}
    >
      <Box
        sx={{
          bgcolor: danger ? (t) => alpha(t.palette.error.main, 0.12) : "primary.light",
          px: 2,
          pt: 1.25,
          pb: 1,
        }}
      >
        <Typography sx={{ ...TYPE.group, color: "text.primary" }}>{title}</Typography>
        {desc && (
          <Typography component="div" sx={{ ...TYPE.sub, color: "text.secondary" }}>
            {desc}
          </Typography>
        )}
      </Box>
      <Box sx={{ pb: 0.5 }}>{children}</Box>
    </Paper>
  );
}
