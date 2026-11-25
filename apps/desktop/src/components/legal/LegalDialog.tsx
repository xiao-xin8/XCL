import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from "@mui/material";
import type { LegalDoc } from "./content";

/**
 * 《用户协议》/《隐私政策》共用外壳。
 *
 * 正文比较长，弹窗按 `md` 铺开、内容区自己滚动（`scrollbarGutter: stable`
 * 防止滚动条出现时正文左右跳）。两份文件各自独立打开，不再挤在同一个弹窗里。
 */
export default function LegalDialog(props: {
  open: boolean;
  doc: LegalDoc;
  onClose: () => void;
}) {
  const { open, doc, onClose } = props;
  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 0.5 }}>{doc.title}</DialogTitle>
      <DialogContent
        dividers
        sx={{
          maxHeight: "78vh",
          overflowY: "auto",
          scrollbarGutter: "stable",
          px: 3.5,
          py: 2,
        }}
      >
        <Typography sx={{ fontSize: 12, color: "text.secondary", mb: 1.5 }}>
          更新日期：{doc.updatedAt}
        </Typography>
        <Typography sx={{ fontSize: 13, lineHeight: 1.9 }}>{doc.intro}</Typography>

        <Stack sx={{ gap: 2, mt: 2 }}>
          {doc.sections.map((section) => (
            <Box key={section.title}>
              <Typography sx={{ fontSize: 13.5, fontWeight: 600, mb: 0.5 }}>
                {section.title}
              </Typography>
              {section.body?.map((line) => (
                <Typography
                  key={line}
                  sx={{ fontSize: 13, color: "text.secondary", lineHeight: 1.9, mb: 0.5 }}
                >
                  {line}
                </Typography>
              ))}
              {section.list && (
                <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.75 }}>
                  {section.list.map((line) => (
                    <Typography
                      key={line}
                      component="li"
                      sx={{ fontSize: 13, color: "text.secondary", lineHeight: 1.9 }}
                    >
                      {line}
                    </Typography>
                  ))}
                </Box>
              )}
            </Box>
          ))}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, pt: 1 }}>
        <Button onClick={onClose}>关闭</Button>
      </DialogActions>
    </Dialog>
  );
}
