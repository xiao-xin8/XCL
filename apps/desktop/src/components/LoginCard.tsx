import { Box, Button, Stack, Typography } from "@mui/material";
import { BUTTON_SX } from "../lib/buttons";
import SettingGroup from "./settings/SettingGroup";

/**
 * 未登录时的占位卡。账号页和联机页共用同一份文案。
 *
 * 之前两处各写一遍，说法还不一致：账号页说「用来登录启动器、官网和联机节点」，
 * 联机页说「只用来连联机节点」—— 后者是过时的，账号早就能登官网了。
 * 同一件事只留一份文案，改的时候不会再漏掉另一半。
 */
export default function LoginCard(props: {
  onLogin: () => void;
  onRegister: () => void;
}) {
  const { onLogin, onRegister } = props;
  return (
    <SettingGroup
      title="登录 XCL 账号"
      desc="登录之后才能查看账号资料、管理外观，以及创建和加入联机房间。"
    >
      <Box sx={{ px: 2, py: 1.5 }}>
        <Typography sx={{ fontSize: 13, color: "text.secondary", lineHeight: 1.7 }}>
          这是{" "}
          <Box component="span" sx={{ fontWeight: 600, color: "text.primary" }}>
            XCL 自己的账号
          </Box>
          ，用来登录启动器、官网和联机节点。它和游戏里的离线、正版、第三方账号
          没有任何关系。
        </Typography>
        <Stack direction="row" sx={{ gap: 1, mt: 1.5 }}>
          <Button variant="contained" sx={{ ...BUTTON_SX, flex: 1 }} onClick={onLogin}>
            登录
          </Button>
          <Button variant="outlined" sx={{ ...BUTTON_SX, flex: 1 }} onClick={onRegister}>
            注册
          </Button>
        </Stack>
      </Box>
    </SettingGroup>
  );
}
