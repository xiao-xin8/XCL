import type { ReactNode } from "react";
import { Box, Stack, Typography, alpha } from "@mui/material";
import { TYPE } from "../../type";

/** 会变宽变窄的数字统一等宽，余额从一位变两位时整块不横移。 */
const NUM = { fontVariantNumeric: "tabular-nums" } as const;

/**
 * 余额块：积分页和兑换商店共用，保证同一个数字在两处长得一样。
 *
 * 主色 8% 底纹 + 统一 16px 圆角（和账号页 `InfoTile` 同一档）；
 * 数字用 26/800 —— 项目里「关于页版本号」也是这一档，再大就只有验证码了。
 */
export default function PointsBalance(props: {
  points: number;
  totalEarned: number;
  checkinCount?: number;
  /** 右侧附加动作（例如「去兑换」），不传就只显示统计。 */
  action?: ReactNode;
}) {
  const { points, totalEarned, checkinCount, action } = props;
  return (
    <Box
      sx={{
        px: 2,
        py: 1.5,
        borderRadius: 1,
        bgcolor: (t) => alpha(t.palette.primary.main, 0.08),
        display: "flex",
        alignItems: "center",
        gap: 2,
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        <Typography sx={{ ...TYPE.sub, color: "text.secondary" }}>可用积分</Typography>
        <Typography sx={{ fontSize: 26, fontWeight: 800, lineHeight: 1.15, ...NUM }}>
          {points}
        </Typography>
      </Box>

      <Box sx={{ flex: 1 }} />

      <Stack direction="row" spacing={2.5} sx={{ alignItems: "flex-start" }}>
        <Stat label="累计获得" value={totalEarned} />
        {checkinCount != null && <Stat label="累计签到" value={checkinCount} suffix="次" />}
      </Stack>

      {action}
    </Box>
  );
}

function Stat(props: { label: string; value: number; suffix?: string }) {
  return (
    <Box sx={{ textAlign: "right" }}>
      <Typography sx={{ ...TYPE.sub, color: "text.secondary", whiteSpace: "nowrap" }}>
        {props.label}
      </Typography>
      <Typography sx={{ ...TYPE.body, fontWeight: 700, ...NUM, whiteSpace: "nowrap" }}>
        {props.value}
        {props.suffix ? (
          <Box component="span" sx={{ ...TYPE.sub, color: "text.secondary", ml: 0.25 }}>
            {props.suffix}
          </Box>
        ) : null}
      </Typography>
    </Box>
  );
}
